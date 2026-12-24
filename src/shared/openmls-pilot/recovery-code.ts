import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import { bytesHash } from '../vault/index.ts';
import { pilotArchiveKeyBytes } from './archive-access.ts';
import {
  draft08PilotSuite,
  encodedBytes,
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from './index.ts';
import type { CapsuleReference } from './index.ts';

const capsuleLimit = 8192;

export interface EncodedRecoveryCapsule {
  reference: CapsuleReference;
  ciphertext: string;
}

export interface RecoveryCodeUpdate {
  directory: string;
  previous: string | null;
  capsule: EncodedRecoveryCapsule;
}

export interface SignedRecoveryCodeUpdate {
  body: RecoveryCodeUpdate;
  directoryProof: string;
  identityProof: string;
}

/** The public account archive key and the signed device authority that set it. */
export interface RecoveryCodeProof {
  directory: string;
  revision: number;
  deviceId: string;
  previous: string | null;
  reference: CapsuleReference;
  directoryProof: string;
  identityProof: string;
}

export function recoveryCodeProof(input: unknown): RecoveryCodeProof {
  const data = object(input);
  keys(data, [
    'directory',
    'revision',
    'deviceId',
    'previous',
    'reference',
    'directoryProof',
    'identityProof',
  ]);
  const revision = data['revision'];
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new AccountError(400, 'Invalid recovery authority revision.');
  return {
    directory: fingerprint(data['directory']),
    revision,
    deviceId: uuid(data['deviceId']),
    previous: data['previous'] === null ? null : uuid(data['previous']),
    reference: recoveryCapsuleReference(data['reference']),
    directoryProof: encodedBytes(data['directoryProof'], 64, true),
    identityProof: encodedBytes(
      data['identityProof'],
      pilotSignatureBytes,
      true,
    ),
  };
}

function capsuleBlock(value: unknown): CapsuleReference['block'] {
  const record = object(value);
  keys(record, ['bytes', 'hash']);
  const size = record['bytes'];
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < 16 ||
    size > capsuleLimit
  )
    throw new AccountError(400, 'Invalid recovery capsule size.');
  return { bytes: size, hash: fingerprint(record['hash']) };
}

export function recoveryCapsuleReference(value: unknown): CapsuleReference {
  const record = object(value);
  const fields = [
    'accountId',
    'id',
    'epoch',
    'salt',
    'identityKey',
    'archiveKey',
    'block',
  ];
  const suite = record['suite'];
  if (Object.hasOwn(record, 'suite')) fields.push('suite');
  keys(record, fields);
  if (
    record['epoch'] !== 1 ||
    (fields.includes('suite') && suite !== draft08PilotSuite)
  )
    throw new AccountError(400, 'Invalid recovery capsule format.');
  return {
    ...(suite === draft08PilotSuite ? { suite } : {}),
    accountId: uuid(record['accountId']),
    id: uuid(record['id']),
    epoch: 1,
    salt: encodedBytes(record['salt'], 32, true),
    identityKey: encodedBytes(record['identityKey'], pilotPublicKeyBytes, true),
    archiveKey: encodedBytes(record['archiveKey'], pilotArchiveKeyBytes, true),
    block: capsuleBlock(record['block']),
  };
}

export async function encodedRecoveryCapsule(
  value: unknown,
): Promise<EncodedRecoveryCapsule> {
  const record = object(value);
  keys(record, ['reference', 'ciphertext']);
  const reference = recoveryCapsuleReference(record['reference']);
  const ciphertext = encodedBytes(record['ciphertext'], capsuleLimit);
  const bytes = base64(ciphertext, capsuleLimit);
  if (
    reference.block.bytes !== bytes.length ||
    reference.block.hash !== (await bytesHash(bytes))
  )
    throw new AccountError(
      400,
      'Recovery capsule ciphertext differs from its reference.',
    );
  return { reference, ciphertext };
}

export async function signedRecoveryCodeUpdate(
  value: unknown,
): Promise<SignedRecoveryCodeUpdate> {
  const record = object(value);
  keys(record, ['body', 'directoryProof', 'identityProof']);
  const body = object(record['body']);
  keys(body, ['directory', 'previous', 'capsule']);
  return {
    body: {
      directory: fingerprint(body['directory']),
      previous: body['previous'] === null ? null : uuid(body['previous']),
      capsule: await encodedRecoveryCapsule(body['capsule']),
    },
    directoryProof: encodedBytes(record['directoryProof'], 64, true),
    identityProof: encodedBytes(
      record['identityProof'],
      pilotSignatureBytes,
      true,
    ),
  };
}

export function recoveryCodeStatement({
  directory,
  previous,
  capsule,
}: Pick<RecoveryCodeUpdate, 'directory' | 'previous'> & {
  capsule: Pick<EncodedRecoveryCapsule, 'reference'>;
}): string {
  return canonical([
    '0xDMme messaging recovery code v1',
    directory,
    previous,
    capsule.reference,
  ]);
}
