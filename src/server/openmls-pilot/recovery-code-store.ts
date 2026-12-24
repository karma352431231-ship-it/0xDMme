import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { canonical } from '../../shared/devices/index.ts';
import { pilotSuite } from '../../shared/openmls-pilot/index.ts';
import type { PilotSuite } from '../../shared/openmls-pilot/index.ts';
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
    'SELECT capsule FROM openmls_pilot.accounts WHERE account_id = $1',
    [accountId],
  );
  return result.rows[0]?.capsule ?? null;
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
  writeSuite: PilotSuite,
  proof: RecoveryCodeProof,
): Promise<boolean> {
  const { capsule, previous } = update;
  const { accountId } = capsule.reference;
  const current = await currentRecoveryCode(client, accountId);
  if (current) {
    if (canonical(current) === canonical(capsule)) {
      const result = await client.query(
        'UPDATE openmls_pilot.accounts SET recovery_proof = $2 WHERE account_id = $1 AND recovery_proof IS NULL',
        [accountId, proof],
      );
      return !!result.rowCount;
    }
    checkReplacement(current, update);
    await client.query(
      'UPDATE openmls_pilot.accounts SET capsule = $2, recovery_proof = $3 WHERE account_id = $1',
      [accountId, capsule, proof],
    );
    return true;
  }
  if (previous !== null)
    throw new AccountError(409, 'There is no recovery code to replace.');
  if ((capsule.reference.suite ?? pilotSuite) !== writeSuite)
    throw new AccountError(409, 'Recovery code requires the active format.');
  await client.query(
    'INSERT INTO openmls_pilot.accounts (account_id, capsule, recovery_proof) VALUES ($1, $2, $3)',
    [accountId, capsule, proof],
  );
  return true;
}
