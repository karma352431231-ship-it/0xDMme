import { AccountError, base64, object } from '../../shared/account/index.ts';
import { eventHash, verify } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import {
  archiveAccessStatement,
  pilotArchiveKeyBytes,
} from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { verifyDeviceProofs } from '../../shared/openmls-pilot/device-binding.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  recoveryCodeProof,
  recoveryCodeStatement,
} from '../../shared/openmls-pilot/recovery-code.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { prepareArchiveKey, withArchiveSeed } from './archive-key-store.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import { openPilotDevice } from './device-custody.ts';
import { refillDevicePackages } from './device-package-refill.ts';
import { bindPilotArchive } from './protected-delivery.ts';

export interface ConversationPort {
  runtime(): Promise<OpenMlsBindings>;
  /** Requests are signed with the session only, so a signer outside the
   * account turn can make the ones that open nothing. */
  request(
    authority: Pick<VaultAuthority, 'session'>,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  publish(
    authority: VaultAuthority,
    wire: string,
    signal: AbortSignal,
  ): Promise<unknown>;
}

const encoder = new TextEncoder();

export async function verifyAccountArchiveKey(input: {
  runtime: OpenMlsBindings;
  proof: unknown;
  history: readonly DirectoryEvent[];
}): Promise<Bytes> {
  const { runtime, history } = input;
  const proof = recoveryCodeProof(input.proof);
  const event = history[proof.revision - 1];
  const device = event?.devices.find(({ id }) => id === proof.deviceId);
  if (
    !event ||
    !device ||
    event.accountId !== proof.reference.accountId ||
    (await eventHash(event)) !== proof.directory
  )
    throw new Error('The messaging recovery key authority does not match.');
  const statement = recoveryCodeStatement({
    directory: proof.directory,
    previous: proof.previous,
    capsule: { reference: proof.reference },
  });
  await verify(device.signing, proof.directoryProof, statement);
  if (
    !runtime.verify_identity_signature(
      base64(proof.reference.identityKey, pilotPublicKeyBytes),
      encoder.encode(statement),
      base64(proof.identityProof, pilotSignatureBytes),
    )
  )
    throw new Error('The messaging recovery identity proof was rejected.');
  return base64(proof.reference.archiveKey, pilotArchiveKeyBytes);
}

export async function senderSigningKey(input: {
  runtime: OpenMlsBindings;
  directory: DirectoryEvent;
  access: ArchiveAccess;
}): Promise<Bytes> {
  const { runtime, access, directory } = input;
  await verifyDeviceProofs(
    access,
    directory,
    runtime.verify_identity_signature,
    await archiveAccessStatement(access.body),
  );
  return base64(access.body.signingKey, pilotPublicKeyBytes);
}

/** The directory signature binds each prekey and its independently sealed archive key. */
export async function activateConversationDevice(input: {
  runtime: OpenMlsBindings;
  port: ConversationPort;
  authority: VaultAuthority;
  signal: AbortSignal;
}): Promise<void> {
  const { runtime, port, authority, signal } = input;
  const locator = authority.session;
  await prepareArchiveKey(locator);
  const device = await openPilotDevice(runtime, locator);
  try {
    await withArchiveSeed(locator, async (seed) => {
      const access = await bindPilotArchive({
        runtime,
        authority,
        device,
        seed,
      });
      await postBinding(
        port,
        authority,
        { operation: 'bind-archive', access },
        signal,
      );
    });
    try {
      await refillDevicePackages({
        runtime,
        device,
        authority,
        request: (payload) => port.request(authority, payload, signal),
      });
    } catch (error) {
      // Archive delivery is already authorized. A full vault can still read its accepted history even when prekey replenishment needs space.
      if (!(error instanceof AccountError) || error.status !== 413) throw error;
    }
  } finally {
    device.free();
  }
}

async function postBinding(
  port: ConversationPort,
  authority: VaultAuthority,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const receipt = object(await port.request(authority, payload, signal));
  if (receipt['status'] !== 'bound')
    throw new Error('The messaging device could not be authorized.');
}
