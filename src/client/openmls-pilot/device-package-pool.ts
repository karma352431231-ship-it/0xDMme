import { encode } from '../../shared/account/index.ts';
import { digest, fingerprint } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import {
  offeredPackageLimit,
  retainedPackageLimit,
} from '../../shared/openmls-pilot/device-package-pool.ts';
import type { Bytes, OpenMlsDevice } from './bindings.ts';
import type { DevicePackageScope } from './device-custody.ts';
import {
  createPilotPackageRecord,
  openPilotKeyPackage,
  packageLimits,
  publicPilotPackage,
  restorePilotPackage,
} from './device-custody.ts';
import {
  commitDeviceCheckpoint,
  readDeviceCheckpoint,
} from './device-secret-store.ts';

interface PackageEntry {
  directory: string;
  hash: string;
  record: Bytes;
}

interface PoolSnapshot {
  revision: number;
  entries: PackageEntry[];
  bytes: Bytes;
}

export interface PackageStatus {
  known: ReadonlySet<string>;
  active: ReadonlySet<string>;
  consumed: ReadonlySet<string>;
}

const headerSize = 132;
const limits = {
  minimum: 1,
  maximum: 1 + retainedPackageLimit * (headerSize + packageLimits.maximum),
};
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
const slot = (locator: ArchiveDevice) =>
  `openmls-key-pool-v1:${archiveDeviceId(locator)}`;

function readEntry(bytes: Bytes, offset: number): PackageEntry {
  const directory = fingerprint(
    decoder.decode(bytes.subarray(offset, offset + 64)),
  );
  const hash = fingerprint(
    decoder.decode(bytes.subarray(offset + 64, offset + 128)),
  );
  const length = new DataView(
    bytes.buffer,
    bytes.byteOffset + offset + 128,
    4,
  ).getUint32(0);
  const start = offset + headerSize;
  if (
    length < packageLimits.minimum ||
    length > packageLimits.maximum ||
    start + length > bytes.length
  )
    throw new Error('Invalid sealed KeyPackage pool entry.');
  return { directory, hash, record: bytes.subarray(start, start + length) };
}

function decodePool(bytes: Bytes): PackageEntry[] {
  const count = bytes[0]!;
  if (count > retainedPackageLimit)
    throw new Error('Invalid sealed KeyPackage pool.');
  const entries: PackageEntry[] = [];
  let offset = 1;
  for (let index = 0; index < count; index++) {
    const entry = readEntry(bytes, offset);
    entries.push(entry);
    offset += headerSize + entry.record.length;
  }
  if (offset !== bytes.length)
    throw new Error('Invalid sealed KeyPackage pool length.');
  return entries;
}

function encodePool(entries: readonly PackageEntry[]): Bytes {
  const size = entries.reduce(
    (sum, entry) => sum + headerSize + entry.record.length,
    1,
  );
  const bytes = new Uint8Array(size);
  bytes[0] = entries.length;
  let offset = 1;
  for (const entry of entries) {
    bytes.set(encoder.encode(entry.directory), offset);
    bytes.set(encoder.encode(entry.hash), offset + 64);
    new DataView(bytes.buffer, offset + 128, 4).setUint32(
      0,
      entry.record.length,
    );
    bytes.set(entry.record, offset + headerSize);
    offset += headerSize + entry.record.length;
  }
  return bytes;
}

async function loadPool(locator: ArchiveDevice): Promise<PoolSnapshot> {
  const saved = await readDeviceCheckpoint(slot(locator), limits);
  if (!saved) return { revision: 0, entries: [], bytes: new Uint8Array(1) };
  try {
    return { ...saved, entries: decodePool(saved.bytes) };
  } catch (error) {
    saved.bytes.fill(0);
    throw error;
  }
}

async function savePool(
  locator: ArchiveDevice,
  revision: number,
  entries: PackageEntry[],
) {
  const bytes = encodePool(entries);
  try {
    return await commitDeviceCheckpoint({
      slot: slot(locator),
      expected: revision,
      bytes,
      limits,
    });
  } finally {
    bytes.fill(0);
  }
}

export async function knownPilotPackages(
  locator: ArchiveDevice,
): Promise<string[]> {
  const pool = await loadPool(locator);
  try {
    return pool.entries.map(({ hash }) => hash);
  } finally {
    pool.bytes.fill(0);
  }
}

async function newEntry(input: DevicePackageScope): Promise<PackageEntry> {
  const record = await createPilotPackageRecord(input);
  try {
    return {
      directory: input.directory,
      hash: await digest(encode(publicPilotPackage(record))),
      record,
    };
  } catch (error) {
    record.fill(0);
    throw error;
  }
}

function eligible(
  entry: PackageEntry,
  directory: string,
  status: PackageStatus,
) {
  return (
    entry.directory === directory &&
    !status.active.has(entry.hash) &&
    !status.consumed.has(entry.hash)
  );
}

function pruneEntries(
  entries: PackageEntry[],
  directory: string,
  status: PackageStatus,
) {
  return entries.filter(
    ({ directory: previous, hash }) =>
      previous === directory ||
      !status.known.has(hash) ||
      status.consumed.has(hash),
  );
}

/** Keep claimed private packages until the corresponding session is durable. */
export async function prepareOfferedPackages(
  input: DevicePackageScope,
  status: PackageStatus,
): Promise<Bytes[]> {
  const { locator, directory } = input;
  const missing = offeredPackageLimit - status.active.size;
  for (let attempt = 0; attempt < 4; attempt++) {
    const pool = await loadPool(locator);
    const generated: PackageEntry[] = [];
    try {
      const next = pruneEntries(pool.entries, directory, status);
      const available = next.filter((entry) =>
        eligible(entry, directory, status),
      );
      const count = Math.min(
        missing - available.length,
        retainedPackageLimit - next.length,
      );
      for (let index = 0; index < count; index++)
        generated.push(await newEntry(input));
      if (
        (next.length !== pool.entries.length || generated.length) &&
        !(await savePool(locator, pool.revision, [...next, ...generated]))
      )
        continue;
      return [...available, ...generated]
        .slice(0, missing)
        .map(({ record }) => publicPilotPackage(record));
    } finally {
      pool.bytes.fill(0);
      for (const entry of generated) entry.record.fill(0);
    }
  }
  throw new Error(
    'Experimental KeyPackage pool changed before saving. Try again.',
  );
}

export async function openPooledPilotKeyPackage(
  input: DevicePackageScope,
  signingKey: Bytes,
  hash: string,
): Promise<OpenMlsDevice | null> {
  const pool = await loadPool(input.locator);
  try {
    const entry = pool.entries.find(
      (item) => item.directory === input.directory && item.hash === hash,
    );
    if (entry) return restorePilotPackage(input, signingKey, entry.record);
  } finally {
    pool.bytes.fill(0);
  }
  return openPilotKeyPackage(input, signingKey, hash);
}

/** A signed group addition identifies the retained package across directory cuts. */
export async function openGroupPilotKeyPackage(
  input: Omit<DevicePackageScope, 'directory'>,
  signingKey: Bytes,
  hash: string,
): Promise<OpenMlsDevice | null> {
  const pool = await loadPool(input.locator);
  try {
    const entry = pool.entries.find((item) => item.hash === hash);
    return entry
      ? restorePilotPackage(
          { ...input, directory: entry.directory },
          signingKey,
          entry.record,
        )
      : null;
  } finally {
    pool.bytes.fill(0);
  }
}

/** Call only after the session checkpoint has been durably committed. */
export async function retirePilotPackages(
  locator: ArchiveDevice,
  hashes: readonly string[],
) {
  if (!hashes.length) return;
  const retired = new Set(hashes);
  for (let attempt = 0; attempt < 4; attempt++) {
    const pool = await loadPool(locator);
    try {
      const next = pool.entries.filter(({ hash }) => !retired.has(hash));
      if (
        next.length === pool.entries.length ||
        (await savePool(locator, pool.revision, next))
      )
        return;
    } finally {
      pool.bytes.fill(0);
    }
  }
  throw new Error(
    'Experimental KeyPackage retirement changed before saving. Try again.',
  );
}
