import { base64, encode, object, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { pilotSuite } from '../../shared/openmls-pilot/index.ts';
import type { CapsuleReference } from '../../shared/openmls-pilot/index.ts';
import {
  recoveryCapsuleReference,
  recoveryCodeStatement,
} from '../../shared/openmls-pilot/recovery-code.ts';
import type { SignedRecoveryCodeUpdate } from '../../shared/openmls-pilot/recovery-code.ts';
import type { SigningAuthority } from '../vault-authority/index.ts';
import { archiveReader, runtimeSuite } from './archive-formats.ts';
import type { Bytes, OpenMlsBindings } from './bindings.ts';
import {
  rememberRecoveryMaterial,
  storedRecoveryMaterial,
} from './recovery-material-store.ts';
import {
  createRecoveryMaterial,
  eraseRecoveryMaterial,
  sealRecoveryCapsule,
  withRecoveryIdentity,
} from './recovery.ts';

export interface RecoveryCodePort {
  runtime: () => Promise<OpenMlsBindings>;
  withSigner: <T>(
    work: (authority: SigningAuthority) => Promise<T>,
  ) => Promise<T>;
  operate: (
    authority: SigningAuthority,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<unknown>;
}

export interface RecoveryCodeDraft {
  readonly code: string;
  save(): Promise<void>;
  close(): void;
}

const encoder = new TextEncoder();

export function decodeRecoveryCode(value: string): Bytes {
  const code = value.trim();
  if (!/^[A-Za-z0-9_-]{43}$/u.test(code))
    throw new Error('Invalid recovery code.');
  return base64(code.replaceAll('-', '+').replaceAll('_', '/') + '=', 32);
}

function checkedSession(
  session: AccountSession,
  authority: SigningAuthority,
): void {
  if (
    authority.session.accountId !== session.accountId ||
    authority.session.deviceId !== session.deviceId
  )
    throw new Error('Recovery code session changed.');
}

export async function recoveryCodeStatus(
  port: RecoveryCodePort,
  session: AccountSession,
  signal: AbortSignal,
): Promise<CapsuleReference | null> {
  return port.withSigner(async (authority) => {
    checkedSession(session, authority);
    const { current } = object(
      await port.operate(
        authority,
        {
          operation: 'recovery-code-status',
          directory: authority.directory,
        },
        signal,
      ),
    );
    if (current === null) return null;
    const reference = recoveryCapsuleReference(current);
    if (reference.accountId !== session.accountId)
      throw new Error('Recovery code status differs from the active account.');
    return reference;
  });
}

async function localMaterial(
  runtime: OpenMlsBindings,
  session: AccountSession,
  current: CapsuleReference | null,
) {
  const existing = await storedRecoveryMaterial(session);
  if (existing) return existing;
  if (current) throw new Error('Recovery keys are unavailable on this device.');
  const generated = createRecoveryMaterial(runtime);
  try {
    await rememberRecoveryMaterial(session, generated);
  } finally {
    eraseRecoveryMaterial(generated);
  }
  const stored = await storedRecoveryMaterial(session);
  if (!stored)
    throw new Error('Recovery keys could not be saved on this device.');
  return stored;
}

async function signedUpdate({
  port,
  session,
  authority,
  current,
  credential,
  signal,
}: {
  port: RecoveryCodePort;
  session: AccountSession;
  authority: SigningAuthority;
  current: CapsuleReference | null;
  credential: Bytes;
  signal: AbortSignal;
}): Promise<SignedRecoveryCodeUpdate> {
  const runtime = await port.runtime();
  const suite = current ? (current.suite ?? pilotSuite) : runtimeSuite(runtime);
  const reader = await archiveReader(runtime, suite);
  signal.throwIfAborted();
  const material = await localMaterial(runtime, session, current);
  try {
    return await withRecoveryIdentity(reader, material, async (identity) => {
      signal.throwIfAborted();
      const { reference, ciphertext } = await sealRecoveryCapsule({
        accountId: session.accountId,
        credential,
        material,
        identity,
        reader,
        suite,
      });
      if (
        current &&
        (reference.identityKey !== current.identityKey ||
          reference.archiveKey !== current.archiveKey)
      )
        throw new Error(
          'Recovery keys differ from the current messaging identity.',
        );
      const body = {
        directory: authority.directory,
        previous: current?.id ?? null,
        capsule: { reference, ciphertext: encode(ciphertext) },
      };
      const statement = recoveryCodeStatement(body);
      return {
        body,
        directoryProof: await authority.sign(statement),
        identityProof: encode(identity.sign(encoder.encode(statement))),
      };
    });
  } finally {
    eraseRecoveryMaterial(material);
  }
}

export function prepareRecoveryCode(input: {
  port: RecoveryCodePort;
  session: AccountSession;
  current: CapsuleReference | null;
  signal: AbortSignal;
}): RecoveryCodeDraft {
  const { port, session, signal } = input;
  signal.throwIfAborted();
  if (session.walletConfirmed !== true)
    throw new Error('Confirm your wallet to save a recovery code.');
  const credential = crypto.getRandomValues(new Uint8Array(32));
  let code = encode(credential)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');
  let pending: SignedRecoveryCodeUpdate | undefined;
  let closed = false;
  let saving: Promise<void> | undefined;
  function close() {
    closed = true;
    code = '';
    credential.fill(0);
    signal.removeEventListener('abort', close);
  }
  signal.addEventListener('abort', close, { once: true });
  return {
    get code() {
      return closed ? '' : code;
    },
    close,
    save() {
      if (closed)
        return Promise.reject(new Error('Recovery code setup ended.'));
      return (saving ??= port
        .withSigner(async (authority) => {
          checkedSession(session, authority);
          pending ??= await signedUpdate({ ...input, authority, credential });
          signal.throwIfAborted();
          const result = object(
            await port.operate(
              authority,
              {
                operation: 'save-recovery-code',
                update: pending,
              },
              signal,
            ),
          );
          if (uuid(result['id']) !== pending.body.capsule.reference.id)
            throw new Error(
              'Recovery code receipt differs from the saved code.',
            );
          close();
        })
        .finally(() => {
          saving = undefined;
        }));
    },
  };
}
