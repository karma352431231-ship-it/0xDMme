import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PilotDeviceBinding } from '../../shared/openmls-pilot/device-binding.ts';
import type { ProtectedOpeningManifest } from '../../shared/openmls-pilot/protected-delivery.ts';

const stalePackages = () =>
  new AccountError(
    409,
    'Experimental MLS key packages changed during sending.',
    'stale-send-material',
  );

interface PreparedPackage {
  record: PilotDeviceBinding;
  hash: string;
}

type PackageNamespace = 'direct' | 'handle';
const packageTables = {
  direct: {
    offers: 'hash_talk.protected_device_package_offers',
    used: 'hash_talk.protected_used_key_packages',
  },
  handle: {
    offers: 'hash_talk.protected_handle_package_offers',
    used: 'hash_talk.protected_handle_used_key_packages',
  },
} as const;

interface PackageAudience {
  namespace?: PackageNamespace;
  access: readonly ArchiveAccess[];
  heads: ReadonlyMap<string, string>;
  hashes?: readonly string[];
}

/** Return a single current unused offer per device, or resolve exact signed claims. */
export async function availableLivePackages(
  client: PoolClient,
  { access, heads, hashes, namespace = 'direct' }: PackageAudience,
): Promise<PreparedPackage[]> {
  const authorized = access.map(({ body }) => ({
    accountId: body.accountId,
    deviceId: body.deviceId,
    signingKey: body.signingKey,
    directory: heads.get(body.accountId),
  }));
  const { rows } = await client.query<PreparedPackage>(
    `SELECT DISTINCT ON (p.account_id,p.device_id) p.record,p.hash
     FROM jsonb_to_recordset($1::jsonb) AS a("accountId" uuid,"deviceId" uuid,"signingKey" text,directory text)
     JOIN ${packageTables[namespace].offers} p
       ON (p.account_id,p.device_id,p.directory)=(a."accountId",a."deviceId",a.directory)
     WHERE p.record->'body'->>'signingKey'=a."signingKey"
       AND ($2::text[] IS NULL OR p.hash=ANY($2::text[]))
       AND NOT EXISTS (SELECT 1 FROM ${packageTables[namespace].used} u WHERE u.hash=p.hash)
     ORDER BY p.account_id,p.device_id,p.priority,p.hash`,
    [JSON.stringify(authorized), hashes ?? null],
  );
  return rows;
}

export async function claimLivePackages(
  client: PoolClient,
  input: {
    opening: ProtectedOpeningManifest;
    access: readonly ArchiveAccess[];
    namespace?: PackageNamespace;
  },
): Promise<void> {
  const { opening, access, namespace = 'direct' } = input;
  const { scope, roster, senderDirectory, recipientDirectory } = opening;
  const sender = {
    accountId: scope.senderAccount,
    deviceId: scope.senderDevice,
  };
  const senderId = archiveDeviceId(sender);
  const keysByDevice = new Map(
    access.map(({ body }) => [archiveDeviceId(body), body.signingKey]),
  );
  const members = roster.members;
  const host = members.find((member) => archiveDeviceId(member) === senderId);
  if (
    host?.packageHash !== null ||
    host.signingKey !== keysByDevice.get(senderId)
  )
    throw stalePackages();
  const packages = await availableLivePackages(client, {
    access,
    namespace,
    hashes: members.flatMap(({ packageHash }) =>
      packageHash ? [packageHash] : [],
    ),
    heads: new Map([
      [scope.senderAccount, senderDirectory],
      [scope.recipientAccount, recipientDirectory],
    ]),
  });
  const available = new Map(
    packages.map(({ record, hash }) => [
      archiveDeviceId(record.body),
      { hash, signingKey: record.body.signingKey },
    ]),
  );
  const claimed = members
    .filter((member) => member !== host)
    .map((member) => {
      const offered = available.get(archiveDeviceId(member));
      if (
        !offered ||
        member.packageHash !== offered.hash ||
        member.signingKey !== offered.signingKey
      )
        throw stalePackages();
      return {
        hash: offered.hash,
        accountId: member.accountId,
        deviceId: member.deviceId,
      };
    });
  const result = await client.query(
    `INSERT INTO ${packageTables[namespace].used} (hash, message_id, account_id, device_id)
     SELECT hash, $1, "accountId", "deviceId"
     FROM jsonb_to_recordset($2::jsonb) AS offered(hash text,"accountId" uuid,"deviceId" uuid)
     ON CONFLICT (hash) DO NOTHING`,
    [scope.id, JSON.stringify(claimed)],
  );
  if (result.rowCount !== claimed.length) throw stalePackages();
}
