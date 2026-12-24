import { base64, encode, keys, object } from '../../shared/account/index.ts';
import { canonical } from '../../shared/devices/index.ts';
import {
  draft08PilotSuite,
  pilotSuite,
  recoveryStatement,
} from '../../shared/openmls-pilot/index.ts';
import type {
  CapsuleReference,
  ConversationScope,
  EnrollmentBody,
  PilotSuite,
} from '../../shared/openmls-pilot/index.ts';
import { bytesHash } from '../../shared/vault/index.ts';
import { openBlock, sealBlock } from '../vault-crypto/index.ts';
import { archiveAllowsAccount, readDirectArchive } from './archive.ts';
import { archiveReader, runtimeSuite } from './archive-formats.ts';
import type { DirectArchive } from './archive.ts';
import type {
  ArchiveBindings,
  Bytes,
  OpenMlsBindings,
  OpenMlsDevice,
  OpenMlsRecoveryIdentity,
} from './bindings.ts';
import type { Participant } from './direct.ts';

export { recoveryStatement } from '../../shared/openmls-pilot/index.ts';
export type { CapsuleReference } from '../../shared/openmls-pilot/index.ts';

const encoder = new TextEncoder();
export const archiveSeedSize = 48;
export const recoveryIdentityLimit = 4096;

export interface RecoveryMaterial {
  seed: Bytes;
  identity: Bytes;
}

type RecoveryHeader = Omit<CapsuleReference, 'block'>;

export interface RecoveryCapsule {
  reference: CapsuleReference;
  ciphertext: Bytes;
}

export interface RecoveryAuthority {
  current(
    accountId: string,
    deviceId: string,
  ): Promise<{
    reference: CapsuleReference;
    challenge: string;
  }>;
  enroll(
    body: EnrollmentBody,
    proof: { identity: Bytes; device: Bytes },
  ): Promise<void>;
}

async function capsuleKey(
  credential: Bytes | null,
  header: RecoveryHeader,
): Promise<CryptoKey> {
  if (credential?.length !== 32)
    throw new Error('Independent recovery credential required');
  const material = await crypto.subtle.importKey(
    'raw',
    credential,
    'HKDF',
    false,
    ['deriveKey'],
  );
  const info = encoder.encode(
    canonical([
      '0xDMme experimental recovery capsule v1',
      header.accountId,
      header.id,
    ]),
  );
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: base64(header.salt, 32), info },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function makeRecoveryCapsule(input: {
  runtime: OpenMlsBindings;
  accountId: string;
  credential: Bytes;
}): Promise<RecoveryCapsule> {
  const { runtime, accountId, credential } = input;
  const suite = runtimeSuite(runtime);
  const material = createRecoveryMaterial(runtime);
  try {
    return await withRecoveryIdentity(runtime, material, (identity) =>
      sealRecoveryCapsule({
        accountId,
        credential,
        material,
        identity,
        reader: runtime,
        suite,
      }),
    );
  } finally {
    eraseRecoveryMaterial(material);
  }
}

export function createRecoveryMaterial(
  runtime: OpenMlsBindings,
): RecoveryMaterial {
  const identity = new runtime.RecoveryIdentity();
  try {
    return {
      seed: crypto.getRandomValues(new Uint8Array(archiveSeedSize)),
      identity: identity.export_for_capsule(),
    };
  } finally {
    identity.free();
  }
}

export function eraseRecoveryMaterial({
  seed,
  identity,
}: RecoveryMaterial): void {
  seed.fill(0);
  identity.fill(0);
}

export async function withRecoveryIdentity<T>(
  reader: ArchiveBindings,
  material: RecoveryMaterial,
  use: (identity: OpenMlsRecoveryIdentity) => Promise<T>,
): Promise<T> {
  const identity = reader.RecoveryIdentity.restore(material.identity);
  try {
    return await use(identity);
  } finally {
    identity.free();
  }
}

export async function sealRecoveryCapsule({
  accountId,
  credential,
  material,
  identity,
  reader,
  suite,
}: {
  accountId: string;
  credential: Bytes;
  material: RecoveryMaterial;
  identity: OpenMlsRecoveryIdentity;
  reader: ArchiveBindings;
  suite: PilotSuite;
}): Promise<RecoveryCapsule> {
  const header: RecoveryHeader = {
    ...(suite === draft08PilotSuite ? { suite } : {}),
    accountId,
    id: crypto.randomUUID(),
    epoch: 1,
    salt: encode(crypto.getRandomValues(new Uint8Array(32))),
    identityKey: encode(identity.signing_key()),
    archiveKey: encode(reader.archive_public_key(material.seed)),
  };
  const ciphertext = await sealBlock(
    await capsuleKey(credential, header),
    header,
    JSON.stringify({
      seed: encode(material.seed),
      identity: encode(material.identity),
    }),
  );
  return {
    reference: {
      ...header,
      block: { bytes: ciphertext.length, hash: await bytesHash(ciphertext) },
    },
    ciphertext,
  };
}

export async function recoverDirectHistory(input: {
  runtime: OpenMlsBindings;
  authority: RecoveryAuthority;
  candidate: Participant;
  candidateDevice: OpenMlsDevice;
  capsule: RecoveryCapsule;
  credential: Bytes | null;
  archive: DirectArchive;
  scope: ConversationScope;
  senderKey: Bytes;
}): Promise<string> {
  const {
    runtime,
    authority,
    candidate,
    candidateDevice,
    capsule,
    credential,
    archive,
    scope,
    senderKey,
  } = input;
  const { reference, challenge } = await authority.current(
    candidate.accountId,
    candidate.deviceId,
  );
  if (
    !archiveAllowsAccount(archive, scope, candidate.accountId) ||
    reference.accountId !== candidate.accountId ||
    canonical(reference) !== canonical(capsule.reference) ||
    capsule.ciphertext.length > 8192
  ) {
    throw new Error('Experimental current recovery capsule mismatch');
  }
  return withOpenedRecovery(
    { runtime, capsule, credential },
    async (material, identity) => {
      const text = await readDirectArchive({
        runtime,
        seed: material.seed,
        senderKey,
        expected: scope,
        record: archive,
        accountId: candidate.accountId,
      });
      await enrollRecoveredDevice({
        authority,
        candidate,
        candidateDevice,
        reference,
        challenge,
        identity,
      });
      return text;
    },
  );
}

/** Unlocks the existing identity and archive key for one local operation. */
export async function withOpenedRecovery<T>(
  input: {
    runtime: OpenMlsBindings;
    capsule: RecoveryCapsule;
    credential: Bytes | null;
  },
  use: (
    material: RecoveryMaterial,
    identity: OpenMlsRecoveryIdentity,
  ) => Promise<T>,
): Promise<T> {
  const { runtime, capsule, credential } = input;
  const { reference, ciphertext } = capsule;
  if (ciphertext.length > 8192)
    throw new Error('Experimental recovery capsule exceeds its size limit');
  const opened = await openBlock(
    await capsuleKey(credential, reference),
    reference,
    ciphertext,
  );
  const payload = object(JSON.parse(opened));
  keys(payload, ['seed', 'identity']);
  const seed = base64(payload['seed'], archiveSeedSize);
  let identityBytes: Bytes | undefined;
  try {
    identityBytes = base64(payload['identity'], 4096);
    const reader = await archiveReader(runtime, reference.suite ?? pilotSuite);
    if (encode(reader.archive_public_key(seed)) !== reference.archiveKey) {
      throw new Error('Experimental recovery archive key mismatch');
    }
    const material = { seed, identity: identityBytes };
    return await withRecoveryIdentity(reader, material, async (identity) => {
      if (encode(identity.signing_key()) !== reference.identityKey) {
        throw new Error('Experimental recovery identity mismatch');
      }
      return use(material, identity);
    });
  } finally {
    seed.fill(0);
    identityBytes?.fill(0);
  }
}

export async function enrollRecoveredDevice(input: {
  authority: Pick<RecoveryAuthority, 'enroll'>;
  candidate: Participant;
  candidateDevice: OpenMlsDevice;
  reference: CapsuleReference;
  challenge: string;
  identity: OpenMlsRecoveryIdentity;
}): Promise<void> {
  const {
    authority,
    candidate,
    candidateDevice,
    reference,
    challenge,
    identity,
  } = input;
  if (reference.accountId !== candidate.accountId)
    throw new Error('Experimental recovery account mismatch');
  const body: EnrollmentBody = {
    accountId: candidate.accountId,
    capsuleId: reference.id,
    challenge,
    deviceId: candidate.deviceId,
    deviceKey: encode(candidate.signingKey),
  };
  const statement = recoveryStatement(body);
  await authority.enroll(body, {
    identity: identity.sign(statement),
    device: candidateDevice.sign_statement(statement),
  });
}
