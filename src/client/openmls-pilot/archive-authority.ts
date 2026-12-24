import { base64 } from '../../shared/account/index.ts';
import { digest, deviceLimit } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  archiveAccess,
  archiveAccessStatement,
  archiveDeviceId,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import { verifyDeviceProofs } from '../../shared/openmls-pilot/device-binding.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';

export interface ArchiveParticipant {
  /** The account directory and recovery public key have already been verified. */
  directory: DirectoryEvent;
  accesses: unknown;
  archiveKey: Bytes;
}

const incomplete = () =>
  new Error('Experimental archive access is incomplete.');

/** Every device in the signed directory must have its own archive key. */
export async function verifiedArchiveAccesses(
  runtime: OpenMlsBindings,
  participant: ArchiveParticipant,
) {
  const ready = await verifiedReadyAccesses(runtime, participant);
  if (ready.length !== participant.directory.devices.length) throw incomplete();
  return ready;
}

/** Only the devices that already have a key, each proven by the signed
 * directory. A missing one costs that device its direct copy, never secrecy:
 * callers always add the account key, which opens the content later. */
export async function verifiedReadyAccesses(
  runtime: OpenMlsBindings,
  participant: ArchiveParticipant,
) {
  const { directory, accesses } = participant;
  if (
    !Array.isArray(accesses) ||
    accesses.length > directory.devices.length ||
    accesses.length > deviceLimit
  )
    throw incomplete();
  const records = accesses.map(archiveAccess);
  if (
    new Set(records.map(({ body }) => archiveDeviceId(body))).size !==
    records.length
  )
    throw new Error('Duplicate experimental archive access.');
  return Promise.all(
    records.map(async (access) => {
      await verifyDeviceProofs(
        access,
        directory,
        runtime.verify_identity_signature,
        await archiveAccessStatement(access.body),
      );
      const { accountId, deviceId, archiveKey } = access.body;
      return {
        device: { accountId, deviceId },
        key: base64(archiveKey, pilotArchiveKeyBytes),
        keyHash: await digest(archiveKey),
        signingKey: access.body.signingKey,
      };
    }),
  );
}
