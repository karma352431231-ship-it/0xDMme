import { encode, object, uuid } from '../../shared/account/index.ts';
import { digest, fingerprint } from '../../shared/devices/index.ts';
import { groupArchiveRecipientId } from '../../shared/openmls-pilot/group-archive.ts';
import type { GroupArchiveGrant } from '../../shared/openmls-pilot/group-archive.ts';
import { recipientGrantBundle } from '../../shared/openmls-pilot/recipient-grants.ts';
import type { RecipientGrantBundle } from '../../shared/openmls-pilot/recipient-grants.ts';
import type { ArchiveDevice } from '../../shared/openmls-pilot/archive-access.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import type { ArchiveParticipant } from './archive-authority.ts';
import { verifiedArchiveAccesses } from './archive-authority.ts';
import { withArchiveSeed } from './archive-key-store.ts';
import { storedRecoveryMaterial } from './recovery-material-store.ts';
import { eraseRecoveryMaterial } from './recovery.ts';

export async function wrapRecipientGrants(input: {
  runtime: OpenMlsBindings;
  context: (
    recipient: import('../../shared/openmls-pilot/group-archive.ts').GroupArchiveRecipient,
  ) => Bytes;
  participant: ArchiveParticipant;
  raw: Bytes;
  /** Groups and stories pass the check that leaves out devices without a key
   * yet, so one person's new device does not stop everyone else. */
  accesses?: typeof verifiedArchiveAccesses;
}): Promise<RecipientGrantBundle> {
  const { runtime, context, participant, raw } = input;
  const accesses = input.accesses ?? verifiedArchiveAccesses;
  const accountId = participant.directory.accountId;
  const materials = await accesses(runtime, participant);
  const destinations = [
    {
      device: { accountId, deviceId: null },
      keyHash: await digest(encode(participant.archiveKey)),
      key: participant.archiveKey,
    },
    ...materials,
  ];
  const grants: GroupArchiveGrant[] = destinations.map(
    ({ device, keyHash, key }) => ({
      ...device,
      keyHash,
      envelope: encode(runtime.seal_archive_key(key, context(device), raw)),
    }),
  );
  grants.sort((a, b) =>
    groupArchiveRecipientId(a) < groupArchiveRecipientId(b) ? -1 : 1,
  );
  return recipientGrantBundle({ accountId, grants });
}

/** Verify that a local recipient key exists before the one-time server grant. */
export async function withOnceGrant<T>(
  input: { local: ArchiveDevice; status: Record<string, unknown> },
  open: (deviceId: string | null, seed: Bytes, keyHash: string) => Promise<T>,
): Promise<T> {
  const raw = input.status['grants'];
  if (input.status['ready'] !== true || !Array.isArray(raw))
    throw new Error('Protected view-once delivery unavailable.');
  const grants = raw.map((value: unknown) => {
    const grant = object(value);
    return {
      deviceId: grant['deviceId'] === null ? null : uuid(grant['deviceId']),
      keyHash: fingerprint(grant['keyHash']),
    };
  });
  return withRecipientGrantSeed(input.local, grants, open);
}

export async function withRecipientGrantSeed<T>(
  local: ArchiveDevice,
  grants: readonly { deviceId: string | null; keyHash: string }[],
  open: (deviceId: string | null, seed: Bytes, keyHash: string) => Promise<T>,
): Promise<T> {
  const device = grants.find(({ deviceId }) => deviceId === local.deviceId);
  if (device)
    return withArchiveSeed(local, (seed) =>
      open(device.deviceId, seed, device.keyHash),
    );
  const root = grants.find(({ deviceId }) => deviceId === null);
  const recovery = root && (await storedRecoveryMaterial(local));
  if (!root || !recovery)
    throw new Error(
      'The protected recipient key is unavailable on this device.',
    );
  try {
    return await open(null, recovery.seed, root.keyHash);
  } finally {
    eraseRecoveryMaterial(recovery);
  }
}
