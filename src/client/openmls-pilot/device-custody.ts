import { encode } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import { pilotPublicKeyBytes } from '../../shared/openmls-pilot/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import type { Bytes, OpenMlsBindings, OpenMlsDevice } from './bindings.ts';
import { openDeviceSecret, retainDeviceSecret } from './device-secret-store.ts';
import { memberIdentity } from './member-identity.ts';

const snapshotLimit = 512 * 1024;
const packageLimit = 64 * 1024;
const identityLimits = {
  minimum: pilotPublicKeyBytes + 1,
  maximum: pilotPublicKeyBytes + snapshotLimit,
};
export const packageLimits = {
  minimum: 5,
  maximum: 4 + packageLimit + snapshotLimit,
};

function deviceSnapshot(device: OpenMlsDevice): Bytes {
  if (!device.export_device_for_sealing)
    throw new Error('Installed OpenMLS device persistence is unavailable.');
  return device.export_device_for_sealing();
}

function restoreDevice(
  runtime: OpenMlsBindings,
  locator: ArchiveDevice,
  key: Bytes,
  snapshot: Bytes,
): OpenMlsDevice {
  if (!runtime.DirectDevice.restore_device)
    throw new Error('Installed OpenMLS device persistence is unavailable.');
  return runtime.DirectDevice.restore_device(
    memberIdentity(locator),
    key,
    snapshot,
  );
}

async function createIdentity(
  runtime: OpenMlsBindings,
  locator: ArchiveDevice,
  slot: string,
): Promise<void> {
  const device = new runtime.DirectDevice(memberIdentity(locator));
  try {
    const key = device.signing_key();
    if (key.length !== pilotPublicKeyBytes)
      throw new Error('OpenMLS device signing key has an unexpected size.');
    const snapshot = deviceSnapshot(device);
    const record = new Uint8Array(pilotPublicKeyBytes + snapshot.length);
    try {
      record.set(key);
      record.set(snapshot, pilotPublicKeyBytes);
      await retainDeviceSecret(slot, record, identityLimits);
    } finally {
      record.fill(0);
      snapshot.fill(0);
    }
  } finally {
    device.free();
  }
}

/** Each independent conversation starts with the same sealed signing identity. */
export async function openPilotDevice(
  runtime: OpenMlsBindings,
  locator: ArchiveDevice,
): Promise<OpenMlsDevice> {
  const slot = `openmls-device-v1:${archiveDeviceId(locator)}`;
  let record = await openDeviceSecret(slot, identityLimits);
  if (!record) {
    await createIdentity(runtime, locator, slot);
    record = await openDeviceSecret(slot, identityLimits);
  }
  if (!record) throw new Error('OpenMLS device identity could not be saved.');
  try {
    return restoreDevice(
      runtime,
      locator,
      record.subarray(0, pilotPublicKeyBytes),
      record.subarray(pilotPublicKeyBytes),
    );
  } finally {
    record.fill(0);
  }
}

export interface DevicePackageScope {
  runtime: OpenMlsBindings;
  locator: ArchiveDevice;
  directory: string;
}

function packageSlot({ locator, directory }: DevicePackageScope): string {
  return `openmls-key-package-v1:${archiveDeviceId(locator)}:${directory}`;
}

function packageLength(record: Bytes): number {
  const size = new DataView(record.buffer, record.byteOffset).getUint32(0);
  if (!size || size > packageLimit || size >= record.length - 4)
    throw new Error('OpenMLS KeyPackage snapshot is invalid.');
  return size;
}

export async function createPilotPackageRecord(
  input: DevicePackageScope,
): Promise<Bytes> {
  const device = await openPilotDevice(input.runtime, input.locator);
  try {
    const packet = device.key_package();
    const snapshot = deviceSnapshot(device);
    const record = new Uint8Array(4 + packet.length + snapshot.length);
    try {
      new DataView(record.buffer).setUint32(0, packet.length);
      record.set(packet, 4);
      record.set(snapshot, 4 + packet.length);
      packageLength(record);
      return record;
    } catch (error) {
      record.fill(0);
      throw error;
    } finally {
      snapshot.fill(0);
    }
  } finally {
    device.free();
  }
}

async function storeKeyPackage(input: DevicePackageScope, slot: string) {
  const record = await createPilotPackageRecord(input);
  try {
    await retainDeviceSecret(slot, record, packageLimits);
  } finally {
    record.fill(0);
  }
}

export function publicPilotPackage(record: Bytes): Bytes {
  return record.slice(4, 4 + packageLength(record));
}

export function restorePilotPackage(
  input: DevicePackageScope,
  signingKey: Bytes,
  record: Bytes,
): OpenMlsDevice {
  return restoreDevice(
    input.runtime,
    input.locator,
    signingKey,
    record.subarray(4 + packageLength(record)),
  );
}

/** The private KeyPackage is sealed before its public half is advertised. */
export async function preparePilotKeyPackage(
  input: DevicePackageScope,
): Promise<Bytes> {
  const slot = packageSlot(input);
  let record = await openDeviceSecret(slot, packageLimits);
  if (!record) {
    await storeKeyPackage(input, slot);
    record = await openDeviceSecret(slot, packageLimits);
  }
  if (!record) throw new Error('OpenMLS KeyPackage could not be saved.');
  try {
    return publicPilotPackage(record);
  } finally {
    record.fill(0);
  }
}

export async function openPilotKeyPackage(
  input: DevicePackageScope,
  signingKey: Bytes,
  expectedHash?: string,
): Promise<OpenMlsDevice | null> {
  const record = await openDeviceSecret(packageSlot(input), packageLimits);
  if (!record) return null;
  try {
    if (
      expectedHash &&
      (await digest(encode(publicPilotPackage(record)))) !== expectedHash
    )
      return null;
    return restorePilotPackage(input, signingKey, record);
  } finally {
    record.fill(0);
  }
}
