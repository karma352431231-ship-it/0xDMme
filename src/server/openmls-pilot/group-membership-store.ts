import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type {
  ArchiveAccess,
  ArchiveDevice,
} from '../../shared/openmls-pilot/archive-access.ts';
import { groupMlsRosterHash } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupMlsMember } from '../../shared/openmls-pilot/group-membership.ts';
import type { GroupStageManifest } from '../../shared/openmls-pilot/group-stage.ts';

type SignedStage = Extract<GroupStageManifest, { version: 3 }>;
const stale = () =>
  new AccountError(
    409,
    'Signed group MLS membership changed.',
    'stale-send-material',
  );

function keyHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function currentMembers(client: PoolClient, groupId: string) {
  const { rows } = await client.query<GroupMlsMember>(
    `SELECT account_id AS "accountId",device_id AS "deviceId",key_hash AS "keyHash"
     FROM hash_talk.protected_group_mls_members WHERE group_id=$1 AND removed_sequence IS NULL`,
    [groupId],
  );
  return new Map(rows.map((member) => [archiveDeviceId(member), member]));
}

async function authorizedMembers(client: PoolClient, group: GroupEvent) {
  const { rows } = await client.query<{
    accountId: string;
    deviceId: string;
    signingKey: string;
  }>(
    `SELECT d.account_id AS "accountId",device->>'id' AS "deviceId",p.signing_key AS "signingKey"
     FROM hash_talk.device_directories d CROSS JOIN LATERAL jsonb_array_elements(d.event->'devices') AS entries(device)
     JOIN hash_talk.protected_devices p ON p.account_id=d.account_id AND p.device_id=(device->>'id')::uuid
     JOIN hash_talk.protected_archive_access a ON (a.account_id,a.device_id)=(p.account_id,p.device_id)
     WHERE d.account_id=ANY($1::uuid[])`,
    [group.members.map(({ accountId }) => accountId)],
  );
  return new Map(
    rows.map((row) => [archiveDeviceId(row), keyHash(row.signingKey)]),
  );
}

async function checkPackages(client: PoolClient, stage: SignedStage) {
  const additions = stage.change.additions;
  const { rows } = await client.query<{
    accountId: string;
    deviceId: string;
    signingKey: string;
    keyPackage: string;
  }>(
    `SELECT b.account_id AS "accountId",b.device_id AS "deviceId",
       b.record->'body'->>'signingKey' AS "signingKey", b.record->'body'->>'keyPackage' AS "keyPackage"
     FROM jsonb_to_recordset($1::jsonb) AS wanted("accountId" uuid,"deviceId" uuid,"packageHash" text)
     JOIN hash_talk.protected_device_package_offers b ON (b.account_id,b.device_id,b.hash)=(wanted."accountId",wanted."deviceId",wanted."packageHash")
     JOIN hash_talk.protected_archive_access a ON (a.account_id,a.device_id)=(b.account_id,b.device_id)
     JOIN hash_talk.device_directories d ON d.account_id=b.account_id
     WHERE d.head=b.directory
       AND a.record->'body'->>'signingKey'=b.record->'body'->>'signingKey'`,
    [JSON.stringify(additions)],
  );
  const packages = new Map(rows.map((row) => [archiveDeviceId(row), row]));
  for (const addition of additions) {
    const current = packages.get(archiveDeviceId(addition));
    if (
      !current ||
      keyHash(current.signingKey) !== addition.keyHash ||
      keyHash(current.keyPackage) !== addition.packageHash
    )
      throw stale();
  }
  const { rowCount } = await client.query(
    'SELECT hash FROM hash_talk.protected_used_key_packages WHERE hash=ANY($1::text[])',
    [additions.map(({ packageHash }) => packageHash)],
  );
  if (rowCount) throw stale();
}

function hasAuthorizedMember(
  current: ReadonlyMap<string, GroupMlsMember>,
  authorized: ReadonlyMap<string, string>,
): boolean {
  return [...current].some(
    ([id, member]) => authorized.get(id) === member.keyHash,
  );
}

function applyRemovalsAndAdditions(
  current: Map<string, GroupMlsMember>,
  authorized: ReadonlyMap<string, string>,
  stage: SignedStage,
) {
  for (const member of stage.change.removals) {
    const id = archiveDeviceId(member);
    if (
      current.get(id)?.keyHash !== member.keyHash ||
      authorized.get(id) === member.keyHash
    )
      throw stale();
    current.delete(id);
  }
  for (const member of stage.change.additions) {
    const id = archiveDeviceId(member);
    if (current.has(id) || authorized.get(id) !== member.keyHash) throw stale();
    current.set(id, member);
  }
  if (
    stage.change.additions.length &&
    [...current].some(([id, member]) => authorized.get(id) !== member.keyHash)
  )
    throw stale();
}

export class GroupMembershipStore {
  async validate(client: PoolClient, group: GroupEvent, stage: SignedStage) {
    const current = await currentMembers(client, stage.groupId);
    const authorized = await authorizedMembers(client, group);
    const actor = archiveDeviceId({
      accountId: stage.publisher,
      deviceId: stage.device,
    });
    const host = stage.change.host;
    if (host) {
      if (
        authorized.get(actor) !== host.keyHash ||
        (stage.sequence === 1 && current.size) ||
        hasAuthorizedMember(current, authorized)
      )
        throw stale();
      // A new MLS ID is permitted only when no member of the prior
      // authenticated roster remains authorized by the current directories.
      current.clear();
      current.set(actor, host);
    } else if (
      !current.has(actor) ||
      current.get(actor)?.keyHash !== authorized.get(actor)
    ) {
      throw stale();
    }
    applyRemovalsAndAdditions(current, authorized, stage);
    if (
      (await groupMlsRosterHash([...current.values()])) !==
      stage.change.rosterHash
    )
      throw stale();
    await checkPackages(client, stage);
    return [...current].every(
      ([id, member]) => authorized.get(id) === member.keyHash,
    );
  }

  async accept(
    client: PoolClient,
    group: GroupEvent,
    id: string,
    stage: SignedStage,
  ) {
    const liveReady = await this.validate(client, group, stage);
    const packages = stage.change.additions;
    const claimed = await client.query(
      `INSERT INTO hash_talk.protected_used_key_packages(hash,group_stage,account_id,device_id)
       SELECT "packageHash",$1,"accountId","deviceId"
       FROM jsonb_to_recordset($2::jsonb) AS offered("packageHash" text,"accountId" uuid,"deviceId" uuid) ON CONFLICT DO NOTHING`,
      [id, JSON.stringify(packages)],
    );
    if (claimed.rowCount !== packages.length) throw stale();
    if (stage.change.host && stage.sequence > 1)
      await client.query(
        'UPDATE hash_talk.protected_group_mls_members SET removed_sequence=$2 WHERE group_id=$1 AND removed_sequence IS NULL',
        [stage.groupId, stage.sequence],
      );
    const joined = [
      ...(stage.change.host ? [stage.change.host] : []),
      ...stage.change.additions,
    ];
    await client.query(
      `INSERT INTO hash_talk.protected_group_mls_members(group_id,account_id,device_id,key_hash,joined_stage,joined_sequence)
       SELECT $1,"accountId","deviceId","keyHash",$2,$3
       FROM jsonb_to_recordset($4::jsonb) AS m("accountId" uuid,"deviceId" uuid,"keyHash" text)`,
      [stage.groupId, id, stage.sequence, JSON.stringify(joined)],
    );
    await client.query(
      `UPDATE hash_talk.protected_group_mls_members m SET removed_sequence=$2
       FROM jsonb_to_recordset($3::jsonb) AS r("accountId" uuid,"deviceId" uuid)
       WHERE m.group_id=$1 AND m.account_id=r."accountId" AND m.device_id=r."deviceId"
         AND m.removed_sequence IS NULL`,
      [stage.groupId, stage.sequence, JSON.stringify(stage.change.removals)],
    );
    return liveReady;
  }

  async sessionStatus(client: PoolClient, group: GroupEvent) {
    const {
      rows: [latest],
    } = await client.query<{
      id: string;
      sequence: string;
      mlsId: string;
      version: string;
    }>(
      `SELECT id,sequence::text,proof->'manifest'->>'mlsId' AS "mlsId",
       proof->'manifest'->>'version' AS version FROM hash_talk.protected_group_stages
       WHERE group_id=$1 AND ready ORDER BY protected_group_stages.sequence DESC LIMIT 1`,
      [group.groupId],
    );
    if (!latest) return null;
    const version = Number(latest.version);
    const hasAuthorizedMembers =
      version !== 3 ||
      hasAuthorizedMember(
        await currentMembers(client, group.groupId),
        await authorizedMembers(client, group),
      );
    return {
      id: latest.id,
      sequence: Number(latest.sequence),
      mlsId: latest.mlsId,
      version,
      hasAuthorizedMembers,
    };
  }

  async hasCurrentMember(
    client: PoolClient,
    groupId: string,
    device: ArchiveDevice,
  ): Promise<boolean> {
    const { rowCount } = await client.query(
      `SELECT 1 FROM hash_talk.protected_group_mls_members
       WHERE group_id=$1 AND account_id=$2 AND device_id=$3 AND removed_sequence IS NULL`,
      [groupId, device.accountId, device.deviceId],
    );
    return Boolean(rowCount);
  }

  async roster(
    client: PoolClient,
    input: { groupId: string; sequence: number; after: ArchiveDevice | null },
  ) {
    const { rows } = await client.query<
      GroupMlsMember & { signingKey: string; access: ArchiveAccess }
    >(
      `SELECT m.account_id AS "accountId",m.device_id AS "deviceId",m.key_hash AS "keyHash",d.signing_key AS "signingKey",a.record AS access
       FROM hash_talk.protected_group_mls_members m JOIN hash_talk.protected_devices d USING(account_id,device_id)
       JOIN hash_talk.protected_archive_access a USING(account_id,device_id)
       WHERE m.group_id=$1 AND m.joined_sequence<=$2 AND (m.removed_sequence IS NULL OR m.removed_sequence>$2)
       AND ($3::uuid IS NULL OR (m.account_id,m.device_id)>($3,$4::uuid))
       ORDER BY m.account_id,m.device_id LIMIT 65`,
      [
        input.groupId,
        input.sequence,
        input.after?.accountId ?? null,
        input.after?.deviceId ?? null,
      ],
    );
    const members = rows.slice(0, 64);
    const last = members.at(-1);
    return {
      members,
      next:
        rows.length > 64 && last
          ? { accountId: last.accountId, deviceId: last.deviceId }
          : null,
    };
  }
}
