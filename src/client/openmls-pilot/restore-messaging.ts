import { base64, encode, object, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { encodedRecoveryCapsule } from '../../shared/openmls-pilot/recovery-code.ts';
import type { OpenMlsBindings } from './bindings.ts';
import { openPilotDevice } from './device-custody.ts';
import { decodeRecoveryCode } from './recovery-code.ts';
import { rememberRecoveryMaterial } from './recovery-material-store.ts';
import { enrollRecoveredDevice, withOpenedRecovery } from './recovery.ts';

export interface RestoreMessagingPort {
  runtime(): Promise<OpenMlsBindings>;
  directory(
    session: AccountSession,
    signal: AbortSignal,
  ): Promise<DirectoryEvent | null>;
  operate(
    session: AccountSession,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
}

export async function restoreMessaging(input: {
  session: AccountSession;
  code: string;
  port: RestoreMessagingPort;
  signal: AbortSignal;
}): Promise<void> {
  const { session, signal, port } = input;
  signal.throwIfAborted();
  if (!session.walletConfirmed)
    throw new Error('Confirm your wallet to recover your messages.');
  const credential = decodeRecoveryCode(input.code);
  try {
    await restoreCurrent({ port, session, signal, credential });
  } finally {
    credential.fill(0);
  }
}

async function restoreCurrent({
  port,
  session,
  signal,
  credential,
}: {
  port: RestoreMessagingPort;
  session: AccountSession;
  signal: AbortSignal;
  credential: ReturnType<typeof decodeRecoveryCode>;
}): Promise<void> {
  const response = object(
    await port.operate(session, { operation: 'start-recovery' }, signal),
  );
  const { reference, ciphertext } = await encodedRecoveryCapsule(
    response['capsule'],
  );
  const current = await port.directory(session, signal);
  if (
    !current ||
    current.accountId !== session.accountId ||
    reference.accountId !== session.accountId ||
    current.revision !== response['revision'] ||
    (await eventHash(current)) !== fingerprint(response['directory'])
  )
    throw new Error('The messaging recovery authority changed. Try again.');
  const challenge = uuid(response['challenge']);
  const runtime = await port.runtime();
  signal.throwIfAborted();
  const device = await openPilotDevice(runtime, session);
  try {
    await withOpenedRecovery(
      {
        runtime,
        credential,
        capsule: { reference, ciphertext: base64(ciphertext, 8192) },
      },
      async (material, identity) => {
        signal.throwIfAborted();
        await enrollRecoveredDevice({
          candidate: {
            accountId: session.accountId,
            deviceId: session.deviceId,
            signingKey: device.signing_key(),
          },
          candidateDevice: device,
          reference,
          challenge,
          identity,
          authority: {
            async enroll(body, proofs) {
              const result = object(
                await port.operate(
                  session,
                  {
                    operation: 'enroll',
                    body,
                    identityProof: encode(proofs.identity),
                    deviceProof: encode(proofs.device),
                  },
                  signal,
                ),
              );
              if (result['status'] !== 'enrolled')
                throw new Error('Messaging recovery proof was not accepted.');
            },
          },
        });
        signal.throwIfAborted();
        await rememberRecoveryMaterial(session, material);
      },
    );
  } finally {
    device.free();
  }
}
