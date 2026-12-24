import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import { openDeviceSecret, retainDeviceSecret } from './device-secret-store.ts';
import { archiveSeedSize, recoveryIdentityLimit } from './recovery.ts';
import type { RecoveryMaterial } from './recovery.ts';

const limits = {
  minimum: archiveSeedSize + 1,
  maximum: archiveSeedSize + recoveryIdentityLimit,
};
const slot = (device: ArchiveDevice) =>
  `recovery-material-v1:${archiveDeviceId(device)}`;

export async function rememberRecoveryMaterial(
  device: ArchiveDevice,
  { seed, identity }: RecoveryMaterial,
): Promise<void> {
  const bytes = new Uint8Array(archiveSeedSize + identity.length);
  try {
    bytes.set(seed);
    bytes.set(identity, archiveSeedSize);
    await retainDeviceSecret(slot(device), bytes, limits);
  } finally {
    bytes.fill(0);
  }
}

export async function storedRecoveryMaterial(
  device: ArchiveDevice,
): Promise<RecoveryMaterial | null> {
  const bytes = await openDeviceSecret(slot(device), limits);
  return (
    bytes && {
      seed: bytes.subarray(0, archiveSeedSize),
      identity: bytes.subarray(archiveSeedSize),
    }
  );
}

export async function hasRecoveryMaterial(
  device: ArchiveDevice,
): Promise<boolean> {
  const bytes = await openDeviceSecret(slot(device), limits);
  if (!bytes) return false;
  bytes.fill(0);
  return true;
}
