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

export async function accountRecoveryRows(
  client: PoolClient,
  accounts: string[],
) {
  const { rows } = await client.query<RecoveryRow>(
    `SELECT account_id AS "accountId",capsule->'reference'->>'archiveKey' AS "archiveKey",
      recovery_proof AS proof FROM openmls_pilot.accounts WHERE account_id=ANY($1::uuid[])`,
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
     LEFT JOIN openmls_pilot.archive_access a
       ON a.account_id=d.account_id AND a.device_id=(device->>'id')::uuid
     WHERE d.account_id=ANY($1::uuid[]) ORDER BY d.account_id,a.device_id`,
    [accounts],
  );
  if (
    rows.some(
      ({ accountId, deviceId, record }) =>
        !record ||
        record.body.accountId !== accountId ||
        record.body.deviceId !== deviceId,
    )
  )
    throw unavailable();
  return rows;
}

export async function accountArchiveMaterial(
  client: PoolClient,
  accounts: string[],
) {
  const recovery = await accountRecoveryRows(client, accounts);
  const devices = await deviceAccessRows(client, accounts);
  return accounts.map((accountId) => ({
    accountId,
    recovery: recoveryCodeProof(
      recovery.find((row) => row.accountId === accountId)?.proof,
    ),
    accesses: devices
      .filter((row) => row.accountId === accountId)
      .map(({ record }) => archiveAccess(record)),
  }));
}
