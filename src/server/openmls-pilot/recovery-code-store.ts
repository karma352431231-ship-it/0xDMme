import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { canonical } from '../../shared/devices/index.ts';
import { recoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import type {
  EncodedRecoveryCapsule,
  RecoveryCodeProof,
  RecoveryCodeUpdate,
} from '../../shared/openmls-pilot/recovery-code.ts';

export async function currentRecoveryCode(
  client: PoolClient,
  accountId: string,
): Promise<EncodedRecoveryCapsule | null> {
  const result = await client.query<{ capsule: EncodedRecoveryCapsule }>(
    'SELECT capsule FROM hash_talk.protected_accounts WHERE account_id = $1',
    [accountId],
  );
  return result.rows[0]?.capsule ?? null;
}

/** The signed authority that set the account's current code. */
export async function currentRecoveryProof(
  client: PoolClient,
  accountId: string,
): Promise<RecoveryCodeProof | null> {
  const result = await client.query<{ proof: unknown }>(
    'SELECT recovery_proof AS proof FROM hash_talk.protected_accounts WHERE account_id = $1',
    [accountId],
  );
  const proof = result.rows[0]?.proof;
  return proof ? recoveryCodeProof(proof) : null;
}

function checkReplacement(
  current: EncodedRecoveryCapsule,
  update: RecoveryCodeUpdate,
): void {
  const { reference } = current;
  const replacement = update.capsule.reference;
  if (update.previous !== reference.id || replacement.id === reference.id)
    throw new AccountError(
      409,
      'Recovery code changed. Open settings and try again.',
    );
  if (
    replacement.identityKey !== reference.identityKey ||
    replacement.archiveKey !== reference.archiveKey ||
    replacement.suite !== reference.suite
  )
    throw new AccountError(
      403,
      'Recovery code must preserve the current messaging keys.',
    );
}

/** The caller holds the account and directory lock for this authorized change. */
export async function saveRecoveryCode(
  client: PoolClient,
  update: RecoveryCodeUpdate,
  proof: RecoveryCodeProof,
): Promise<boolean> {
  const { capsule, previous } = update;
  const { accountId } = capsule.reference;
  const current = await currentRecoveryCode(client, accountId);
  if (current) {
    if (canonical(current) === canonical(capsule)) {
      const result = await client.query(
        'UPDATE hash_talk.protected_accounts SET recovery_proof = $2 WHERE account_id = $1 AND recovery_proof IS NULL',
        [accountId, proof],
      );
      return !!result.rowCount;
    }
    checkReplacement(current, update);
    await client.query(
      'UPDATE hash_talk.protected_accounts SET capsule = $2, recovery_proof = $3 WHERE account_id = $1',
      [accountId, capsule, proof],
    );
    return true;
  }
  if (previous !== null)
    throw new AccountError(409, 'There is no recovery code to replace.');
  await client.query(
    'INSERT INTO hash_talk.protected_accounts (account_id, capsule, recovery_proof) VALUES ($1, $2, $3)',
    [accountId, capsule, proof],
  );
  return true;
}
