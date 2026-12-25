import type { PoolClient } from 'pg';
import type { AccountSession } from '../../shared/account/index.ts';
import { AccountError } from '../../shared/account/index.ts';
import { digest } from '../../shared/devices/index.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import { offeredPackageLimit } from '../../shared/openmls-pilot/device-package-pool.ts';

interface PoolUpdate {
  session: AccountSession;
  directory: string;
  known: readonly string[];
  bindings: readonly PilotDeviceBinding[];
}

async function discardUnavailable(
  client: PoolClient,
  { session, directory }: PoolUpdate,
) {
  await client.query(
    `DELETE FROM hash_talk.protected_device_key_packages p
     WHERE account_id=$1 AND device_id=$2 AND
       (directory<>$3 OR EXISTS (SELECT 1 FROM hash_talk.protected_used_key_packages u WHERE u.hash=p.hash))`,
    [session.accountId, session.deviceId, directory],
  );
}

async function activePackages(client: PoolClient, { session }: PoolUpdate) {
  const { rows } = await client.query<{ hash: string }>(
    `SELECT p.hash FROM hash_talk.protected_device_key_packages p
     WHERE account_id=$1 AND device_id=$2
       AND NOT EXISTS (SELECT 1 FROM hash_talk.protected_used_key_packages u WHERE u.hash=p.hash)
     ORDER BY p.hash`,
    [session.accountId, session.deviceId],
  );
  return rows.map(({ hash }) => hash);
}

async function appendPackages(client: PoolClient, input: PoolUpdate) {
  const candidates = await Promise.all(
    input.bindings.map(async (record) => ({
      hash: await digest(record.body.keyPackage),
      record,
    })),
  );
  const { session, directory } = input;
  const result = await client.query(
    `INSERT INTO hash_talk.protected_device_key_packages(account_id,device_id,directory,hash,record)
     SELECT $1,$2,$3,c.hash,c.record
     FROM jsonb_to_recordset($4::jsonb) AS c(hash text,record jsonb)
     WHERE NOT EXISTS (SELECT 1 FROM hash_talk.protected_used_key_packages u WHERE u.hash=c.hash)
       AND NOT EXISTS (SELECT 1 FROM hash_talk.protected_device_key_packages p WHERE p.account_id=$1 AND p.device_id=$2 AND p.hash=c.hash)
     ORDER BY c.hash
     LIMIT GREATEST(0,$5::integer-(SELECT count(*)::integer FROM hash_talk.protected_device_key_packages WHERE account_id=$1 AND device_id=$2))
     ON CONFLICT DO NOTHING`,
    [
      session.accountId,
      session.deviceId,
      directory,
      JSON.stringify(candidates),
      offeredPackageLimit,
    ],
  );
  return !!result.rowCount;
}

/** Serialize replenishment for this device while directory authority remains locked. */
export async function syncDevicePackages(
  client: PoolClient,
  input: PoolUpdate,
) {
  const { session, known } = input;
  const identity = await client.query<{ signing_key: string }>(
    'SELECT signing_key FROM hash_talk.protected_devices WHERE account_id=$1 AND device_id=$2 FOR UPDATE',
    [session.accountId, session.deviceId],
  );
  const key = identity.rows[0]?.signing_key;
  if (!key || input.bindings.some(({ body }) => body.signingKey !== key))
    throw new AccountError(
      403,
      'Experimental messaging device is unauthorized.',
    );
  await discardUnavailable(client, input);
  const added =
    !!input.bindings.length && (await appendPackages(client, input));
  const active = await activePackages(client, input);
  const { rows } = await client.query<{ hash: string }>(
    `SELECT hash FROM hash_talk.protected_used_key_packages
     WHERE account_id=$1 AND device_id=$2 AND hash=ANY($3::text[])`,
    [session.accountId, session.deviceId, known],
  );
  return { active, consumed: rows.map(({ hash }) => hash), added };
}
