import { AccountError } from '../../shared/account/index.ts';
import { digest, eventHash, fingerprint } from '../../shared/devices/index.ts';
import {
  pilotDeviceBinding,
  verifyPilotDeviceBinding,
} from '../../shared/openmls-pilot/device-binding.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  offeredPackageLimit,
  packageHashes,
  retainedPackageLimit,
} from '../../shared/openmls-pilot/device-package-pool.ts';
import type {
  SocialContext,
  SocialCryptoStore,
  SocialDmStore,
} from '../database/index.ts';
import { privateRecovery } from './handle-identity.ts';

interface HandlePackageAuthority {
  social: Pick<SocialDmStore, 'limits'>;
  crypto: Pick<SocialCryptoStore, 'ready' | 'ownDevice'>;
  verifier: PilotSignatureVerifier;
}

async function offers(
  dependencies: HandlePackageAuthority,
  context: SocialContext,
  data: Record<string, unknown>,
) {
  const alias = await dependencies.crypto.ownDevice(context);
  const directory = await dependencies.crypto.ready(context);
  const head = fingerprint(data['handleDirectory']);
  const known = packageHashes(data['known'], retainedPackageLimit);
  const raw = data['bindings'];
  if (
    head !== (await eventHash(directory)) ||
    !Array.isArray(raw) ||
    raw.length > offeredPackageLimit
  )
    throw new AccountError(409, 'Handle key package authority changed.');
  const { rows } = await context.client.query<{ signing_key: string }>(
    `SELECT record->'body'->>'signingKey' AS signing_key FROM hash_talk.protected_handle_archive_access WHERE profile_id=$1 AND device_id=$2 FOR UPDATE`,
    [context.actor.id, alias],
  );
  if (!rows[0])
    throw new AccountError(403, 'Protected handle device is unauthorized.');
  const candidates = [];
  for (const value of raw) {
    const record = pilotDeviceBinding(value);
    if (
      record.body.accountId !== context.actor.id ||
      record.body.deviceId !== alias ||
      record.body.directory !== head ||
      record.body.signingKey !== rows[0].signing_key
    )
      throw new AccountError(409, 'Handle key package identity differs.');
    await verifyPilotDeviceBinding(record, directory, dependencies.verifier);
    candidates.push({ hash: await digest(record.body.keyPackage), record });
  }
  return { alias, head, known, candidates };
}

/** Bounded offers and consumed-package tombstones use only handle aliases. */
export async function refillHandlePackages(
  dependencies: HandlePackageAuthority,
  context: SocialContext,
  data: Record<string, unknown>,
) {
  await privateRecovery(context);
  const { alias, head, known, candidates } = await offers(
    dependencies,
    context,
    data,
  );
  const profile = context.actor.id;
  const client = context.client;
  await client.query(
    `DELETE FROM hash_talk.protected_handle_key_packages p WHERE account_id=$1 AND device_id=$2 AND (directory<>$3 OR EXISTS(SELECT 1 FROM hash_talk.protected_handle_used_key_packages u WHERE u.hash=p.hash))`,
    [profile, alias, head],
  );
  if (candidates.length) {
    const inserted = await client.query(
      `INSERT INTO hash_talk.protected_handle_key_packages(account_id,device_id,directory,hash,record,owner_account) SELECT $1,$2,$3,c.hash,c.record,$6 FROM jsonb_to_recordset($4::jsonb) c(hash text,record jsonb) WHERE NOT EXISTS(SELECT 1 FROM hash_talk.protected_handle_used_key_packages u WHERE u.hash=c.hash) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_handle_key_packages p WHERE p.hash=c.hash) ORDER BY c.hash LIMIT GREATEST(0,$5::integer-(SELECT count(*)::integer FROM hash_talk.protected_handle_key_packages WHERE account_id=$1 AND device_id=$2)) ON CONFLICT DO NOTHING`,
      [
        profile,
        alias,
        head,
        JSON.stringify(candidates),
        offeredPackageLimit,
        context.authority.session.accountId,
      ],
    );
    if (inserted.rowCount) await dependencies.social.limits(context);
  }
  const active = await client.query<{ hash: string }>(
    'SELECT hash FROM hash_talk.protected_handle_key_packages WHERE account_id=$1 AND device_id=$2 ORDER BY hash',
    [profile, alias],
  );
  const consumed = await client.query<{ hash: string }>(
    'SELECT hash FROM hash_talk.protected_handle_used_key_packages WHERE account_id=$1 AND device_id=$2 AND hash=ANY($3::text[])',
    [profile, alias, known],
  );
  return {
    active: active.rows.map(({ hash }) => hash),
    consumed: consumed.rows.map(({ hash }) => hash),
  };
}
