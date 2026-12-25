import type { PoolClient } from 'pg';
import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { canonical, digest, fingerprint } from '../../shared/devices/index.ts';
import {
  groupCanRead,
  groupEvent,
  groupEventHash,
} from '../../shared/groups/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import type {
  GroupArchiveProof,
  GroupArchiveGrant,
} from '../../shared/openmls-pilot/group-archive.ts';
import {
  groupLinkGrant,
  groupLinkStatement,
} from '../../shared/openmls-pilot/group-link-history.ts';
import type { GroupLinkGrant } from '../../shared/openmls-pilot/group-link-history.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type { GroupStore, ContactAuthority } from '../database/index.ts';
import { linkedHistoryTarget } from './link-history.ts';
import type { LinkHistoryDependencies } from './link-history.ts';
interface Dependencies extends LinkHistoryDependencies {
  groups: Pick<
    GroupStore,
    'withGroupAuthority' | 'assertGroupControlCapacity' | 'writable'
  >;
}
interface EpochRow {
  id: string;
  group_id: string;
  epoch: number;
  proof: GroupArchiveProof;
  event: unknown;
}
const unavailable = () =>
  new AccountError(404, 'Linked group history unavailable.');
async function sourceGrant(
  client: PoolClient,
  row: EpochRow,
  session: AccountSession,
) {
  const { accountId, deviceId } = session;
  const linked = await client.query<{ grant: GroupLinkGrant }>(
    'SELECT record AS "grant" FROM hash_talk.protected_group_link_grants WHERE archive=$1 AND account_id=$2 AND device_id=$3',
    [row.id, accountId, deviceId],
  );
  if (linked.rows[0]) return { linked: linked.rows[0].grant };
  const { rows } = await client.query<{ grant: GroupArchiveGrant }>(
    `SELECT value AS "grant" FROM hash_talk.protected_group_archive_pages p CROSS JOIN LATERAL jsonb_array_elements(p.body->'grants') value WHERE p.archive=$1 AND p.body->'grants' @> jsonb_build_array(jsonb_build_object('accountId',$2::text)) AND value->>'accountId'=$2 AND (value->>'deviceId'=$3 OR value->'deviceId'='null'::jsonb) ORDER BY (value->>'deviceId'=$3) DESC NULLS LAST LIMIT 1`,
    [row.id, accountId, deviceId],
  );
  return rows[0] ? { original: rows[0].grant } : null;
}
async function page(
  dependencies: Dependencies,
  client: PoolClient,
  session: AccountSession,
  input: { device: string; after: string | null },
) {
  await linkedHistoryTarget(dependencies, client, session, input.device);
  const { rows } = await client.query<EpochRow>(
    `SELECT e.id,e.group_id,e.epoch,e.proof,g.event FROM hash_talk.group_members m JOIN hash_talk.groups g ON g.id=m.group_id JOIN hash_talk.protected_group_archive_epochs e ON e.group_id=g.id WHERE m.account_id=$1 AND NOT g.deleted AND e.ready AND ($2::uuid IS NULL OR e.id>$2) AND EXISTS(SELECT 1 FROM hash_talk.protected_group_history_copies c WHERE c.archive_id=e.id AND c.ready AND c.proof IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_link_grants l WHERE l.archive=e.id AND l.account_id=$1 AND l.device_id=$3) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_group_archive_pages p WHERE p.archive=e.id AND p.body->'grants' @> jsonb_build_array(jsonb_build_object('accountId',$1::text,'deviceId',$3::text))) ORDER BY e.id LIMIT 4`,
    [session.accountId, input.after, input.device],
  );
  const items = [];
  for (const row of rows) {
    const event = groupEvent(row.event);
    if (!groupCanRead(event, session.accountId, row.epoch)) continue;
    const grant = await sourceGrant(client, row, session);
    if (grant)
      items.push({
        id: row.id,
        groupId: row.group_id,
        head: await groupEventHash(event),
        proof: row.proof,
        grant,
      });
  }
  return { items, next: rows.length === 4 ? rows.at(-1)!.id : null };
}
async function validateGrant(
  dependencies: Dependencies,
  client: PoolClient,
  session: AccountSession,
  input: { group: GroupEvent; grant: GroupLinkGrant },
) {
  const { group, grant } = input;
  const { body, groupId, envelope, signature } = grant;
  const target = await linkedHistoryTarget(
    dependencies,
    client,
    session,
    body.targetDevice,
  );
  const { rows } = await client.query<{
    proof: GroupArchiveProof;
    epoch: number;
  }>(
    `SELECT e.proof,e.epoch FROM hash_talk.protected_group_archive_epochs e WHERE id=$1 AND group_id=$2 AND ready AND EXISTS(SELECT 1 FROM hash_talk.protected_group_history_copies c WHERE c.archive_id=e.id AND c.ready AND c.proof IS NOT NULL) FOR UPDATE`,
    [body.message, groupId],
  );
  const row = rows[0];
  if (
    !row ||
    !groupCanRead(group, session.accountId, row.epoch) ||
    body.accountId !== session.accountId ||
    body.sourceDevice !== session.deviceId ||
    body.linkDirectory !== target.linkDirectory ||
    body.messageHash !== (await digest(canonical(row.proof))) ||
    body.keyHash !== (await digest(target.access.body.archiveKey)) ||
    body.envelopeHash !== (await digest(envelope))
  )
    throw unavailable();
  if (
    !dependencies.verify(
      base64(target.sourceKey, pilotPublicKeyBytes),
      groupLinkStatement(groupId, body),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Linked group history signature rejected.');
}
async function publish(
  dependencies: Dependencies,
  authority: ContactAuthority,
  input: { head: string; grant: GroupLinkGrant },
) {
  const { grant, head } = input;
  return dependencies.groups.withGroupAuthority(
    authority,
    { groupId: grant.groupId, head },
    async (client, group) => {
      await dependencies.groups.writable(client, grant.groupId);
      await validateGrant(dependencies, client, authority.session, {
        group,
        grant,
      });
      const { body } = grant;
      const added = await client.query<{ charge: number }>(
        `INSERT INTO hash_talk.protected_group_link_grants(archive,account_id,device_id,record) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING octet_length(record::text)+512 AS charge`,
        [body.message, body.accountId, body.targetDevice, grant],
      );
      if (added.rowCount) {
        await client.query(
          'UPDATE hash_talk.protected_group_archive_epochs SET charge=charge+$2 WHERE id=$1',
          [body.message, added.rows[0]!.charge],
        );
        await dependencies.groups.assertGroupControlCapacity(
          client,
          grant.groupId,
        );
      }
      return { status: 'saved' };
    },
  );
}
export function createGroupLinkOperations(dependencies: Dependencies) {
  return (session: AccountSession, data: Record<string, unknown>) => {
    const authority = { session, directory: fingerprint(data['directory']) };
    if (data['operation'] === 'protected-link-group-page') {
      keys(data, ['operation', 'directory', 'device', 'after']);
      return dependencies.contacts.withMessageRead(authority, (client) =>
        page(dependencies, client, session, {
          device: uuid(data['device']),
          after: data['after'] === null ? null : uuid(data['after']),
        }),
      );
    }
    if (data['operation'] === 'protected-link-group-publish') {
      keys(data, ['operation', 'directory', 'head', 'grant']);
      return publish(dependencies, authority, {
        head: fingerprint(data['head']),
        grant: groupLinkGrant(data['grant']),
      });
    }
    throw unavailable();
  };
}
export function isGroupLinkOperation(operation: unknown): boolean {
  return (
    operation === 'protected-link-group-page' ||
    operation === 'protected-link-group-publish'
  );
}
