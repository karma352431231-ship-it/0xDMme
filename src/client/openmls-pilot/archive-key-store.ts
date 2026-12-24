import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import type { Bytes } from './bindings.ts';
import { openDeviceSecret, retainDeviceSecret } from './device-secret-store.ts';

const seedBytes = 48;
const limits = { minimum: seedBytes, maximum: seedBytes };

/** Authorized setup persists the local root before it can publish any archive access. */
export async function prepareArchiveKey(device: ArchiveDevice): Promise<void> {
  const seed = crypto.getRandomValues(new Uint8Array(seedBytes));
  try {
    await retainDeviceSecret(archiveDeviceId(device), seed, limits);
  } finally {
    seed.fill(0);
  }
}

export async function withArchiveSeed<T>(
  device: ArchiveDevice,
  use: (seed: Bytes) => T | Promise<T>,
): Promise<T> {
  const seed = await openDeviceSecret(archiveDeviceId(device), limits);
  if (!seed) throw new Error('Experimental archive key is unavailable.');
  try {
    return await use(seed);
  } finally {
    seed.fill(0);
  }
}
