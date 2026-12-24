import { canonical } from '../../shared/devices/index.ts';
import type { Bytes } from './bindings.ts';

const databaseName = '0xdmme-experimental-sealed-archive-keys';
const storeName = 'keys';
const ivBytes = 12;
const tagBits = 128;
const encoder = new TextEncoder();

interface SealedDeviceSecret {
  wrapping: CryptoKey;
  iv: Bytes;
  ciphertext: ArrayBuffer;
}

export interface SecretLimits {
  minimum: number;
  maximum: number;
}

function isSealedMaterial(
  value: object,
  { minimum, maximum }: SecretLimits,
): value is Pick<SealedDeviceSecret, 'iv' | 'ciphertext'> {
  if (!(
    'iv' in value &&
    value.iv instanceof Uint8Array &&
    value.iv.length === ivBytes &&
    'ciphertext' in value &&
    value.ciphertext instanceof ArrayBuffer
  ))
    return false;
  const size = value.ciphertext.byteLength - tagBits / 8;
  return size >= minimum && size <= maximum;
}

function transaction<T>(
  mode: 'readonly' | 'readwrite',
  work: (store: IDBObjectStore, complete: (value: T) => void) => void,
  timeout = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(databaseName, 1);
    let database: IDBDatabase | undefined;
    let active: IDBTransaction | undefined;
    let result: T;
    let finished = false;
    const timer = setTimeout(fail, timeout);
    function finish(): void {
      finished = true;
      clearTimeout(timer);
      database?.close();
    }
    function fail(): void {
      if (finished) return;
      finish();
      try {
        active?.abort();
      } catch {
        // The transaction may have ended.
      }
      reject(new Error('Experimental archive key storage is unavailable.'));
    }
    opening.onblocked = fail;
    opening.onerror = fail;
    opening.onupgradeneeded = () => {
      if (finished) opening.transaction?.abort();
      else opening.result.createObjectStore(storeName);
    };
    opening.onsuccess = () => {
      database = opening.result;
      if (finished) return database.close();
      database.onversionchange = fail;
      try {
        active = database.transaction(storeName, mode, {
          durability: 'strict',
        });
        active.onerror = fail;
        active.onabort = fail;
        active.oncomplete = () => {
          if (finished) return;
          finish();
          resolve(result);
        };
        work(active.objectStore(storeName), (value) => {
          result = value;
        });
      } catch {
        fail();
      }
    };
  });
}

function wrappingKey(value: unknown): value is CryptoKey {
  return (
    value instanceof CryptoKey &&
    value.type === 'secret' &&
    !value.extractable &&
    value.algorithm.name === 'AES-GCM' &&
    'length' in value.algorithm &&
    value.algorithm.length === 256 &&
    value.usages.includes('encrypt') &&
    value.usages.includes('decrypt')
  );
}

function sealedSecret(
  value: unknown,
  limits: SecretLimits,
): SealedDeviceSecret {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('wrapping' in value) ||
    !wrappingKey(value.wrapping) ||
    !isSealedMaterial(value, limits)
  )
    throw new Error('Protected device secret is unavailable.');
  return {
    wrapping: value.wrapping,
    iv: Uint8Array.from(value.iv),
    ciphertext: value.ciphertext,
  };
}

function sealParameters(slot: string, iv: Bytes): AesGcmParams {
  return {
    name: 'AES-GCM',
    iv,
    tagLength: tagBits,
    additionalData: encoder.encode(
      canonical(['0xDMme experimental device archive seal v1', slot]),
    ),
  };
}

/** Repeated setup keeps the first committed secret for the device slot. */
export async function retainDeviceSecret(
  slot: string,
  secret: Bytes,
  limits: SecretLimits,
): Promise<void> {
  const candidate = await sealDeviceSecret(slot, secret, limits);
  const result = await transaction<unknown>('readwrite', (store, complete) => {
    const reading: IDBRequest<unknown> = store.get(slot);
    reading.onsuccess = () => {
      if (reading.result !== undefined) complete(reading.result);
      else {
        store.add(candidate, slot);
        complete(candidate);
      }
    };
  });
  sealedSecret(result, limits);
}

async function sealDeviceSecret(
  slot: string,
  secret: Bytes,
  limits: SecretLimits,
): Promise<SealedDeviceSecret> {
  const wrapping = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
  const ciphertext = await crypto.subtle.encrypt(
    sealParameters(slot, iv),
    wrapping,
    secret,
  );
  return sealedSecret({ wrapping, iv, ciphertext }, limits);
}

export async function openDeviceSecret(
  slot: string,
  limits: SecretLimits,
): Promise<Bytes | null> {
  const value = await readSecret(slot);
  if (value === undefined) return null;
  return decryptDeviceSecret(slot, value, limits);
}

function readSecret(slot: string): Promise<unknown> {
  return transaction<unknown>('readonly', (store, complete) => {
    const reading: IDBRequest<unknown> = store.get(slot);
    reading.onsuccess = () => complete(reading.result);
  });
}

async function decryptDeviceSecret(
  slot: string,
  value: unknown,
  limits: SecretLimits,
): Promise<Bytes> {
  const { wrapping, iv, ciphertext } = sealedSecret(value, limits);
  return new Uint8Array(
    await crypto.subtle.decrypt(sealParameters(slot, iv), wrapping, ciphertext),
  );
}

function checkpointRevision(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value !== 'object' ||
    value === null ||
    !('revision' in value) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1
  )
    throw new Error('Protected checkpoint revision is unavailable.');
  return value.revision;
}

export async function readDeviceCheckpoint(
  slot: string,
  limits: SecretLimits,
): Promise<{ revision: number; bytes: Bytes } | null> {
  const record = await readSecret(slot);
  if (record === undefined) return null;
  const revision = checkpointRevision(record);
  return {
    revision,
    bytes: await decryptDeviceSecret(`${slot}:${revision}`, record, limits),
  };
}

export async function commitDeviceCheckpoint(input: {
  slot: string;
  expected: number;
  bytes: Bytes;
  limits: SecretLimits;
}): Promise<boolean> {
  const { slot, expected, bytes, limits } = input;
  const revision = expected + 1;
  const sealed = await sealDeviceSecret(`${slot}:${revision}`, bytes, limits);
  return transaction<boolean>('readwrite', (store, complete) => {
    const reading: IDBRequest<unknown> = store.get(slot);
    reading.onsuccess = () => {
      try {
        if (checkpointRevision(reading.result) !== expected)
          return complete(false);
        store.put({ ...sealed, revision }, slot);
        complete(true);
      } catch {
        store.transaction.abort();
      }
    };
  });
}

const chunkSize = 4 * 1024 * 1024;
const chunkLimits = { minimum: 1, maximum: chunkSize };
const chunkManifestLimits = { minimum: 2, maximum: 1024 };
const chunkPartLimit = 16;
const chunkTimeout = 60_000;

interface ChunkedHeader {
  revision: number;
  lengths: number[];
  manifest: SealedDeviceSecret;
}

interface ChunkedScope {
  slot: string;
  maximum: number;
}

function checkedChunkLengths(raw: unknown, maximum: number): number[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > chunkPartLimit)
    throw new Error('Protected chunked checkpoint length is unavailable.');
  const lengths = raw.map((length: unknown) => {
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > maximum
    )
      throw new Error('Protected chunked checkpoint part is invalid.');
    return length;
  });
  if (lengths.reduce((sum, length) => sum + length, 0) > maximum)
    throw new Error('Protected chunked checkpoint exceeds its budget.');
  return lengths;
}

function chunkedHeader(raw: unknown, maximum: number): ChunkedHeader | null {
  if (raw === undefined) return null;
  const revision = checkpointRevision(raw);
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('lengths' in raw) ||
    !('manifest' in raw)
  )
    throw new Error('Protected chunked checkpoint header is unavailable.');
  return {
    revision,
    lengths: checkedChunkLengths(raw.lengths, maximum),
    manifest: sealedSecret(raw.manifest, chunkManifestLimits),
  };
}

function chunkCount(lengths: readonly number[]): number {
  return lengths.reduce(
    (sum, length) => sum + Math.ceil(length / chunkSize),
    0,
  );
}

function chunkSlot(slot: string, revision: number, index: number): string {
  return `${slot}:${revision}:chunk:${index}`;
}

function manifestSlot(slot: string, revision: number): string {
  return `${slot}:${revision}:chunk-manifest`;
}

async function sealCheckpointChunks(
  slot: string,
  revision: number,
  parts: readonly Bytes[],
) {
  const chunks: SealedDeviceSecret[] = [];
  for (const part of parts) {
    for (let offset = 0; offset < part.length; offset += chunkSize) {
      const slice = part.subarray(offset, offset + chunkSize);
      chunks.push(
        await sealDeviceSecret(
          chunkSlot(slot, revision, chunks.length),
          slice,
          chunkLimits,
        ),
      );
    }
  }
  return chunks;
}

function deleteCheckpointChunks(
  store: IDBObjectStore,
  slot: string,
  previous: ChunkedHeader,
) {
  const count = chunkCount(previous.lengths);
  for (let index = 0; index < count; index++)
    store.delete(chunkSlot(slot, previous.revision, index));
}

/** The header, all parts and removal of the previous revision commit in one IDB transaction. */
export async function commitChunkedDeviceCheckpoint(
  input: ChunkedScope & {
    expected: number;
    parts: readonly Bytes[];
  },
): Promise<boolean> {
  const { slot, expected, maximum, parts } = input;
  const revision = expected + 1;
  const lengths = checkedChunkLengths(
    parts.map(({ length }) => length),
    maximum,
  );
  const manifest = await sealDeviceSecret(
    manifestSlot(slot, revision),
    encoder.encode(canonical(lengths)),
    chunkManifestLimits,
  );
  const chunks = await sealCheckpointChunks(slot, revision, parts);
  return transaction<boolean>(
    'readwrite',
    (store, complete) => {
      const reading: IDBRequest<unknown> = store.get(slot);
      reading.onsuccess = () => {
        try {
          const previous = chunkedHeader(reading.result, maximum);
          if ((previous?.revision ?? 0) !== expected) return complete(false);
          if (previous) deleteCheckpointChunks(store, slot, previous);
          chunks.forEach((chunk, index) =>
            store.put(chunk, chunkSlot(slot, revision, index)),
          );
          store.put({ revision, lengths, manifest }, slot);
          complete(true);
        } catch {
          store.transaction.abort();
        }
      };
    },
    chunkTimeout,
  );
}

interface StoredChunks {
  header: ChunkedHeader;
  chunks: unknown[];
}

function readChunks(
  store: IDBObjectStore,
  slot: string,
  header: ChunkedHeader,
  complete: (value: StoredChunks) => void,
) {
  const count = chunkCount(header.lengths);
  const chunks: unknown[] = new Array(count);
  let remaining = count;
  if (!remaining) return complete({ header, chunks });
  for (let index = 0; index < count; index++) {
    const reading: IDBRequest<unknown> = store.get(
      chunkSlot(slot, header.revision, index),
    );
    reading.onsuccess = () => {
      chunks[index] = reading.result;
      if (!--remaining) complete({ header, chunks });
    };
  }
}

function readChunkedRecord({
  slot,
  maximum,
}: ChunkedScope): Promise<StoredChunks | null> {
  return transaction<StoredChunks | null>(
    'readonly',
    (store, complete) => {
      const reading: IDBRequest<unknown> = store.get(slot);
      reading.onsuccess = () => {
        try {
          const header = chunkedHeader(reading.result, maximum);
          if (!header) return complete(null);
          readChunks(store, slot, header, complete);
        } catch {
          store.transaction.abort();
        }
      };
    },
    chunkTimeout,
  );
}

function insertOpenedChunk(part: Bytes, offset: number, opened: Bytes) {
  try {
    if (opened.length !== Math.min(chunkSize, part.length - offset))
      throw new Error('Protected chunked checkpoint part differs.');
    part.set(opened, offset);
  } finally {
    opened.fill(0);
  }
}

async function decryptCheckpointPart(
  input: {
    slot: string;
    header: ChunkedHeader;
    chunks: unknown[];
    position: { index: number };
  },
  length: number,
): Promise<Bytes> {
  const { slot, header, chunks, position } = input;
  const part = new Uint8Array(length);
  try {
    for (let offset = 0; offset < length; offset += chunkSize) {
      const index = position.index++;
      const opened = await decryptDeviceSecret(
        chunkSlot(slot, header.revision, index),
        chunks[index],
        chunkLimits,
      );
      insertOpenedChunk(part, offset, opened);
    }
    return part;
  } catch (error) {
    part.fill(0);
    throw error;
  }
}

/** Seal each bounded chunk separately; the authenticated manifest binds the logical boundaries. */
export async function readChunkedDeviceCheckpoint(
  scope: ChunkedScope,
): Promise<{
  revision: number;
  parts: Bytes[];
} | null> {
  const stored = await readChunkedRecord(scope);
  if (!stored) return null;
  const { header, chunks } = stored;
  const manifest = await decryptDeviceSecret(
    manifestSlot(scope.slot, header.revision),
    header.manifest,
    chunkManifestLimits,
  );
  try {
    if (new TextDecoder().decode(manifest) !== canonical(header.lengths))
      throw new Error('Protected chunked checkpoint manifest differs.');
  } finally {
    manifest.fill(0);
  }
  const parts: Bytes[] = [];
  const position = { index: 0 };
  try {
    for (const length of header.lengths)
      parts.push(
        await decryptCheckpointPart(
          { slot: scope.slot, header, chunks, position },
          length,
        ),
      );
    return { revision: header.revision, parts };
  } catch (error) {
    for (const part of parts) part.fill(0);
    throw error;
  }
}
