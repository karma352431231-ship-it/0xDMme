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
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  ephemeralGrant,
  ephemeralKind,
  ephemeralLinkStatement,
} from '../../shared/openmls-pilot/ephemeral-link.ts';
import type {
  LinkedEphemeralGrant,
  LinkedEphemeralKind,
} from '../../shared/openmls-pilot/ephemeral-link.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import type {
  ContactAuthority,
  GroupStore,
  StatusStore,
  LinkedEphemeralLookup,
  SocialContext,
} from '../database/index.ts';
import { linkedHistoryTarget } from './link-history.ts';
import type { LinkHistoryDependencies } from './link-history.ts';
import { linkedHandleDestination } from './handle-link-history.ts';
import type { HandleLinkDependencies } from './handle-link-history.ts';

export const readLinkedEphemeral: LinkedEphemeralLookup = async (
  client,
  input,
) => {
  const { kind, id, accountId, deviceId } = input;
  const { rows } = await client.query<{
    record: LinkedEphemeralGrant;
    source: ArchiveAccess;
  }>(
    `SELECT e.record,coalesce(a.record,h.record) AS source FROM hash_talk.protected_ephemeral_link_grants e LEFT JOIN hash_talk.protected_archive_access a ON e.kind<>'public-once' AND a.account_id=e.account_id AND a.device_id=(e.record->'body'->>'sourceDevice')::uuid LEFT JOIN hash_talk.protected_handle_archive_access h ON e.kind='public-once' AND h.profile_id=(e.record->'body'->>'accountId')::uuid AND h.device_id=(e.record->'body'->>'sourceDevice')::uuid WHERE e.kind=$1 AND e.id=$2 AND e.account_id=$3 AND e.device_id=$4`,
    [kind, id, accountId, deviceId],
  );
  return rows[0]?.source
    ? { grant: rows[0].record, source: rows[0].source }
    : null;
};
interface Dependencies extends LinkHistoryDependencies {
  groups?: Pick<GroupStore, 'withGroupAuthority'>;
  status?: Pick<StatusStore, 'withReadable'>;
  handles?: HandleLinkDependencies;
}
interface Subject {
  id: string;
  hash: string;
  subject: unknown;
  bundle: unknown;
  peer: string;
  group?: unknown;
  epoch?: number;
  linked?: LinkedEphemeralGrant | null;
}
const unavailable = () =>
  new AccountError(404, 'Linked ephemeral delivery unavailable.');
const directOnceSql = `SELECT v.id,v.hash,v.header AS subject,v.header->'bundle' AS bundle,v.sender AS peer FROM hash_talk.view_once_payloads v WHERE v.scope=$4 AND v.recipient=$1 AND v.attached AND v.ready AND v.consumed_at IS NULL AND v.header->>'version'='2' AND (v.scope='private' AND EXISTS(SELECT 1 FROM hash_talk.protected_deliveries m WHERE m.id=v.id AND m.deletion IS NULL AND m.copy->'manifest'->>'viewOnceHash'=v.hash) OR v.scope='public' AND EXISTS(SELECT 1 FROM hash_talk.social_messages m WHERE m.id=v.id AND m.body->>'version'='2' AND m.body->'viewOnce'->>'hash'=v.hash)) AND ($2::uuid IS NULL OR v.id>$2) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_ephemeral_link_grants e WHERE e.kind=$5 AND e.id=v.id AND e.account_id=$1 AND e.device_id=$3) ORDER BY v.id LIMIT 8`;
const groupOnceSql = `SELECT v.id,v.hash,v.manifest AS subject,d.key AS bundle,v.sender AS peer,g.event AS "group",v.epoch FROM hash_talk.group_view_once_deliveries d JOIN hash_talk.group_view_once_payloads v ON v.id=d.message_id JOIN hash_talk.groups g ON g.id=v.group_id WHERE d.account_id=$1 AND d.consumed_at IS NULL AND d.key IS NOT NULL AND v.attached AND v.ready AND v.manifest->>'version'='2' AND EXISTS(SELECT 1 FROM hash_talk.group_packets m WHERE m.id=v.id AND m.group_id=v.group_id AND m.body->'viewOnce'->>'hash'=v.hash) AND NOT g.deleted AND ($2::uuid IS NULL OR v.id>$2) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_ephemeral_link_grants e WHERE e.kind='group-once' AND e.id=v.id AND e.account_id=$1 AND e.device_id=$3) ORDER BY v.id LIMIT 8`;
const statusSql = `SELECT r.status_id AS id,r.hash,r.envelope AS subject,r.envelope->'recipient'->'grants' AS bundle,p.author AS peer FROM hash_talk.status_recipients r JOIN hash_talk.status_posts p ON p.id=r.status_id WHERE r.account_id=$1 AND p.state='published' AND p.expires_at>now() AND r.envelope->>'version'='2' AND ($2::uuid IS NULL OR p.id>$2) AND NOT EXISTS(SELECT 1 FROM hash_talk.protected_ephemeral_link_grants e WHERE e.kind='status' AND e.id=p.id AND e.account_id=$1 AND e.device_id=$3) ORDER BY p.id LIMIT 8`;
async function subjects(
  client: PoolClient,
  account: string,
  input: { kind: LinkedEphemeralKind; device: string; after: string | null },
): Promise<Subject[]> {
  const args = [account, input.after, input.device];
  if (input.kind === 'group-once')
    return (await client.query<Subject>(groupOnceSql, args)).rows;
  if (input.kind === 'status')
    return (await client.query<Subject>(statusSql, args)).rows;
  return (
    await client.query<Subject>(directOnceSql, [
      ...args,
      input.kind === 'public-once' ? 'public' : 'private',
      input.kind,
    ])
  ).rows;
}
async function permitted(
  dependencies: Dependencies,
  client: PoolClient,
  account: string,
  input: { kind: LinkedEphemeralKind; rows: Subject[] },
) {
  const { kind, rows } = input;
  const peers = [...new Set(rows.map(({ peer }) => peer))];
  if (kind === 'status') {
    const blocked = await dependencies.contacts.messageBlockedBatch(
      client,
      account,
      peers,
    );
    return rows.filter(({ peer }) => peer === account || !blocked.has(peer));
  }
  if (kind === 'group-once')
    return rows.filter(
      (row) =>
        row.group &&
        row.epoch !== undefined &&
        groupCanRead(groupEvent(row.group), account, row.epoch),
    );
  const allowed = await dependencies.contacts.messageDeliveryBatch(
    client,
    account,
    peers,
  );
  return rows.filter(({ peer }) => allowed.has(peer));
}
async function addSources(
  client: PoolClient,
  session: AccountSession,
  input: { kind: LinkedEphemeralKind; rows: Subject[] },
) {
  const { kind, rows } = input;
  const result = await client.query<{
    id: string;
    record: LinkedEphemeralGrant;
  }>(
    'SELECT id,record FROM hash_talk.protected_ephemeral_link_grants WHERE kind=$1 AND account_id=$2 AND device_id=$3 AND id=ANY($4::uuid[])',
    [kind, session.accountId, session.deviceId, rows.map(({ id }) => id)],
  );
  const linked = new Map(result.rows.map(({ id, record }) => [id, record]));
  return rows.map((row) => ({ ...row, linked: linked.get(row.id) ?? null }));
}
async function page(
  dependencies: Dependencies,
  client: PoolClient,
  session: AccountSession,
  input: { kind: LinkedEphemeralKind; device: string; after: string | null },
) {
  await linkedHistoryTarget(dependencies, client, session, input.device);
  const rows = await subjects(client, session.accountId, input);
  const visible = await permitted(dependencies, client, session.accountId, {
    kind: input.kind,
    rows,
  });
  return {
    items: await addSources(client, session, {
      kind: input.kind,
      rows: visible,
    }),
    next: rows.length === 8 ? rows.at(-1)!.id : null,
  };
}
async function publicPage(
  dependencies: HandleLinkDependencies,
  context: SocialContext,
  input: { device: string; after: string | null },
) {
  const material = await linkedHandleDestination(
    dependencies,
    context,
    input.device,
  );
  if (!material) return { material: null, items: [], next: null };
  const rows = await subjects(
    context.client,
    context.authority.session.accountId,
    { kind: 'public-once', ...input },
  );
  // The private subject query routes through account IDs; the public relation
  // check uses the authenticated actor IDs stored in the signed manifest.
  const peers = rows.map((row) =>
    String((row.subject as { sender: string }).sender),
  );
  const allowed = await dependencies.social.deliveryBatch(context, peers);
  const visible = rows.filter((_, index) => allowed.has(peers[index]!));
  return {
    material,
    items: await addSources(context.client, context.authority.session, {
      kind: 'public-once',
      rows: visible,
    }),
    next: rows.length === 8 ? rows.at(-1)!.id : null,
  };
}
async function write(
  dependencies: Dependencies,
  client: PoolClient,
  session: AccountSession,
  input: {
    grant: LinkedEphemeralGrant;
    targetDevice: string;
    key: string;
    hash: string;
  },
) {
  const { grant, targetDevice, key, hash } = input;
  const { body } = grant;
  if (
    body.messageHash !== hash ||
    body.envelopeHash !== (await digest(grant.envelope)) ||
    !dependencies.verify(
      base64(key, pilotPublicKeyBytes),
      ephemeralLinkStatement(grant),
      base64(grant.signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Linked ephemeral proof differs.');
  const result = await client.query(
    `INSERT INTO hash_talk.protected_ephemeral_link_grants(kind,id,account_id,device_id,record) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [grant.kind, body.message, session.accountId, targetDevice, grant],
  );
  if (result.rowCount)
    await dependencies.quota.assertProtectedQuota(
      client,
      session.accountId,
      session.accountId,
    );
  return { status: 'saved' };
}
async function privateWrite(
  dependencies: Dependencies,
  client: PoolClient,
  session: AccountSession,
  input: { grant: LinkedEphemeralGrant; hash: string },
) {
  const { grant, hash } = input;
  const { body } = grant,
    target = await linkedHistoryTarget(
      dependencies,
      client,
      session,
      body.targetDevice,
    );
  if (
    body.accountId !== session.accountId ||
    body.sourceDevice !== session.deviceId ||
    body.linkDirectory !== target.linkDirectory ||
    body.keyHash !== (await digest(target.access.body.archiveKey))
  )
    throw unavailable();
  return write(dependencies, client, session, {
    grant,
    targetDevice: body.targetDevice,
    key: target.sourceKey,
    hash,
  });
}
async function currentOnce(
  client: PoolClient,
  session: AccountSession,
  id: string,
  kind: 'private-once' | 'public-once',
) {
  const { rows } = await client.query<{
    hash: string;
    sender: string;
    sender_actor: string;
  }>(
    `SELECT hash,sender,sender_actor FROM hash_talk.view_once_payloads WHERE id=$1 AND recipient=$2 AND scope=$3 AND attached AND ready AND consumed_at IS NULL AND header->>'version'='2' FOR UPDATE`,
    [id, session.accountId, kind === 'private-once' ? 'private' : 'public'],
  );
  if (!rows[0]) throw unavailable();
  return rows[0];
}
async function publishPrivateOnce(
  dependencies: Dependencies,
  authority: ContactAuthority,
  grant: LinkedEphemeralGrant,
) {
  const peer = await dependencies.contacts.withMessageRead(
    authority,
    async (client) => {
      const { rows } = await client.query<{ sender: string }>(
        "SELECT sender FROM hash_talk.view_once_payloads WHERE id=$1 AND recipient=$2 AND scope='private'",
        [grant.body.message, authority.session.accountId],
      );
      if (!rows[0]) throw unavailable();
      return rows[0].sender;
    },
  );
  return dependencies.contacts.withMessageConsent(
    authority,
    peer,
    async (client) => {
      const row = await currentOnce(
        client,
        authority.session,
        grant.body.message,
        'private-once',
      );
      return privateWrite(dependencies, client, authority.session, {
        grant,
        hash: row.hash,
      });
    },
  );
}
async function publishStatus(
  dependencies: Dependencies,
  authority: ContactAuthority,
  grant: LinkedEphemeralGrant,
) {
  if (!dependencies.status) throw unavailable();
  return dependencies.status.withReadable(
    authority,
    grant.body.message,
    async (client) => {
      const { rows } = await client.query<{ envelope: unknown }>(
        'SELECT envelope FROM hash_talk.status_recipients WHERE status_id=$1 AND account_id=$2',
        [grant.body.message, authority.session.accountId],
      );
      if (!rows[0]) throw unavailable();
      return privateWrite(dependencies, client, authority.session, {
        grant,
        hash: await digest(canonical(rows[0].envelope)),
      });
    },
  );
}
async function publishGroup(
  dependencies: Dependencies,
  authority: ContactAuthority,
  grant: LinkedEphemeralGrant,
) {
  if (!dependencies.groups) throw unavailable();
  const group = await dependencies.contacts.withMessageRead(
    authority,
    async (client) => {
      const { rows } = await client.query<{ event: unknown }>(
        `SELECT g.event FROM hash_talk.group_view_once_payloads v JOIN hash_talk.groups g ON g.id=v.group_id JOIN hash_talk.group_view_once_deliveries d ON d.message_id=v.id AND d.account_id=$2 WHERE v.id=$1`,
        [grant.body.message, authority.session.accountId],
      );
      if (!rows[0]) throw unavailable();
      return groupEvent(rows[0].event);
    },
  );
  return dependencies.groups.withGroupAuthority(
    authority,
    { groupId: group.groupId, head: await groupEventHash(group) },
    async (client, state) => {
      const { rows } = await client.query<{ hash: string; epoch: number }>(
        `SELECT v.hash,v.epoch FROM hash_talk.group_view_once_payloads v JOIN hash_talk.group_view_once_deliveries d ON d.message_id=v.id WHERE v.id=$1 AND d.account_id=$2 AND d.consumed_at IS NULL AND d.key IS NOT NULL AND v.attached AND v.ready AND v.manifest->>'version'='2' AND EXISTS(SELECT 1 FROM hash_talk.group_packets m WHERE m.id=v.id AND m.group_id=v.group_id AND m.body->'viewOnce'->>'hash'=v.hash) FOR UPDATE OF v,d`,
        [grant.body.message, authority.session.accountId],
      );
      if (
        !rows[0] ||
        !groupCanRead(state, authority.session.accountId, rows[0].epoch)
      )
        throw unavailable();
      return privateWrite(dependencies, client, authority.session, {
        grant,
        hash: rows[0].hash,
      });
    },
  );
}
async function publishPublic(
  dependencies: Dependencies,
  authority: ContactAuthority,
  grant: LinkedEphemeralGrant,
) {
  const handles = dependencies.handles,
    route = grant.route;
  if (!handles || !route) throw unavailable();
  const peer = await dependencies.contacts.withMessageRead(
    authority,
    async (client) => {
      const { rows } = await client.query<{ sender_actor: string }>(
        `SELECT sender_actor FROM hash_talk.view_once_payloads WHERE id=$1 AND recipient=$2 AND scope='public'`,
        [grant.body.message, authority.session.accountId],
      );
      if (!rows[0]) throw unavailable();
      return rows[0].sender_actor;
    },
  );
  return handles.social.withConversationAuthority(
    authority,
    peer,
    async (context) => {
      await handles.social.requireConversation(context, peer);
      const dest = await linkedHandleDestination(
        handles,
        context,
        route.targetPrivateDevice,
      );
      if (
        !dest ||
        route.sourcePrivateDevice !== authority.session.deviceId ||
        route.handleDirectory !== dest.handleDirectory ||
        grant.body.accountId !== dest.profile ||
        grant.body.sourceDevice !== dest.source.body.deviceId ||
        grant.body.targetDevice !== dest.target.body.deviceId ||
        grant.body.linkDirectory !== dest.linkDirectory ||
        grant.body.keyHash !== (await digest(dest.target.body.archiveKey))
      )
        throw unavailable();
      const row = await currentOnce(
        context.client,
        authority.session,
        grant.body.message,
        'public-once',
      );
      return write(dependencies, context.client, authority.session, {
        grant,
        targetDevice: route.targetPrivateDevice,
        key: dest.source.body.signingKey,
        hash: row.hash,
      });
    },
  );
}
function publish(
  dependencies: Dependencies,
  authority: ContactAuthority,
  grant: LinkedEphemeralGrant,
) {
  switch (grant.kind) {
    case 'private-once':
      return publishPrivateOnce(dependencies, authority, grant);
    case 'public-once':
      return publishPublic(dependencies, authority, grant);
    case 'group-once':
      return publishGroup(dependencies, authority, grant);
    case 'status':
      return publishStatus(dependencies, authority, grant);
  }
}
export function createEphemeralLinkOperations(dependencies: Dependencies) {
  return (session: AccountSession, data: Record<string, unknown>) => {
    const authority = { session, directory: fingerprint(data['directory']) };
    if (data['operation'] === 'protected-link-ephemeral-publish') {
      keys(data, ['operation', 'directory', 'grant']);
      return publish(dependencies, authority, ephemeralGrant(data['grant']));
    }
    keys(data, ['operation', 'directory', 'kind', 'device', 'after']);
    const kind = ephemeralKind(data['kind']),
      device = uuid(data['device']),
      after = data['after'] === null ? null : uuid(data['after']);
    if (kind === 'public-once')
      return (
        dependencies.handles?.social.withOptionalActorRead(
          authority,
          (context) =>
            context
              ? publicPage(dependencies.handles!, context, { device, after })
              : Promise.resolve({ material: null, items: [], next: null }),
        ) ?? Promise.resolve({ material: null, items: [], next: null })
      );
    return dependencies.contacts.withMessageRead(authority, (client) =>
      page(dependencies, client, session, { kind, device, after }),
    );
  };
}
