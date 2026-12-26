import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { archiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import { recoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import type { RecoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';

const unavailable = () =>
  new AccountError(
    409,
    'Protected account archive access is incomplete.',
    'stale-send-material',
  );

interface RecoveryRow {
  accountId: string;
  archiveKey: string;
  proof: RecoveryCodeProof | null;
}

/** Which of these accounts already saved their recovery code. */
export async function accountsWithRecovery(
  client: PoolClient,
  accounts: readonly string[],
): Promise<Set<string>> {
  const { rows } = await client.query<{ id: string }>(
    'SELECT account_id AS id FROM hash_talk.protected_accounts WHERE account_id=ANY($1::uuid[]) AND recovery_proof IS NOT NULL',
    [accounts],
  );
  return new Set(rows.map(({ id }) => id));
}

/** Says whose code is missing, because only that person can solve it. */
export async function requireRecoveryCodes(
  client: PoolClient,
  actor: string,
  accounts: readonly string[],
): Promise<void> {
  const ready = await accountsWithRecovery(client, accounts);
  if (accounts.every((account) => ready.has(account))) return;
  throw new AccountError(
    409,
    accounts.includes(actor) && !ready.has(actor)
      ? 'Save your recovery code before messaging.'
      : 'This person still needs to save their recovery code.',
  );
}

export async function accountRecoveryRows(
  client: PoolClient,
  accounts: string[],
) {
  const { rows } = await client.query<RecoveryRow>(
    `SELECT account_id AS "accountId",capsule->'reference'->>'archiveKey' AS "archiveKey",
      recovery_proof AS proof FROM hash_talk.protected_accounts WHERE account_id=ANY($1::uuid[])`,
    [accounts],
  );
  if (
    rows.length !== accounts.length ||
    rows.some(
      ({ proof, archiveKey, accountId }) =>
        !proof ||
        proof.reference.archiveKey !== archiveKey ||
        proof.reference.accountId !== accountId,
    )
  )
    throw unavailable();
  return rows;
}

async function deviceAccessRows(client: PoolClient, accounts: string[]) {
  const { rows } = await client.query<{
    accountId: string;
    deviceId: string;
    record: ArchiveAccess | null;
  }>(
    `SELECT d.account_id AS "accountId",device->>'id' AS "deviceId",a.record
     FROM hash_talk.device_directories d CROSS JOIN LATERAL jsonb_array_elements(d.event->'devices') AS entries(device)
     LEFT JOIN hash_talk.protected_archive_access a
       ON a.account_id=d.account_id AND a.device_id=(device->>'id')::uuid
     WHERE d.account_id=ANY($1::uuid[]) ORDER BY d.account_id,a.device_id`,
    [accounts],
  );
  if (
    rows.some(
      ({ accountId, deviceId, record }) =>
        record &&
        (record.body.accountId !== accountId ||
          record.body.deviceId !== deviceId),
    )
  )
    throw unavailable();
  return rows;
}

function accountMaterial(
  accounts: string[],
  recovery: RecoveryRow[],
  devices: Awaited<ReturnType<typeof deviceAccessRows>>,
) {
  return accounts.map((accountId) => ({
    accountId,
    recovery: recoveryCodeProof(
      recovery.find((row) => row.accountId === accountId)?.proof,
    ),
    accesses: devices
      .filter((row) => row.accountId === accountId && row.record)
      .map(({ record }) => archiveAccess(record)),
  }));
}

/** Leaves out devices still waiting for their archive key. The account key,
 * always present, opens the same content for them later. */
export async function readyArchiveMaterial(
  client: PoolClient,
  accounts: string[],
) {
  const recovery = await accountRecoveryRows(client, accounts);
  return accountMaterial(
    accounts,
    recovery,
    await deviceAccessRows(client, accounts),
  );
}
