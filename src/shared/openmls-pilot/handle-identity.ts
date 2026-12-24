import { AccountError, keys, object } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { encodedBytes } from './index.ts';
import { encodedRecoveryCapsule, recoveryCodeProof } from './recovery-code.ts';
import type {
  EncodedRecoveryCapsule,
  RecoveryCodeProof,
} from './recovery-code.ts';

/** This private owner capsule never belongs to a peer directory response. */
export interface HandleIdentityCapsule {
  proof: RecoveryCodeProof;
  capsule: EncodedRecoveryCapsule;
  privateKeyHash: string;
  envelope: string;
}

export async function handleIdentityCapsule(
  value: unknown,
): Promise<HandleIdentityCapsule> {
  const data = object(value);
  keys(data, ['proof', 'capsule', 'privateKeyHash', 'envelope']);
  const proof = recoveryCodeProof(data['proof']);
  const capsule = await encodedRecoveryCapsule(data['capsule']);
  if (
    proof.previous !== null ||
    canonical(proof.reference) !== canonical(capsule.reference)
  )
    throw new AccountError(400, 'Handle recovery identity differs.');
  return {
    proof,
    capsule,
    privateKeyHash: fingerprint(data['privateKeyHash']),
    envelope: encodedBytes(data['envelope'], 2048),
  };
}

export async function handleCapsuleContext(
  accountId: string,
  reference: RecoveryCodeProof['reference'],
): Promise<Uint8Array<ArrayBuffer>> {
  return new TextEncoder().encode(
    canonical([
      '0xDMme private handle capsule v1',
      accountId,
      await digest(canonical(reference)),
    ]),
  );
}
