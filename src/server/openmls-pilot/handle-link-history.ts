import type { PoolClient } from 'pg';
import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { digest, eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import {
  handleLinkGrant,
  handleLinkStatement,
} from '../../shared/openmls-pilot/handle-link-history.ts';
import type { HandleLinkGrant } from '../../shared/openmls-pilot/handle-link-history.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import { protectedHandlePacket } from '../../shared/social-dm/index.ts';
import type {
  ContactAuthority,
  SocialContext,
  SocialCryptoStore,
  SocialDmStore,
  SocialHistoryStore,
} from '../database/index.ts';
import { linkedHistoryTarget } from './link-history.ts';
import type { LinkHistoryDependencies } from './link-history.ts';
export interface HandleLinkDependencies extends LinkHistoryDependencies {
  social: SocialDmStore;
  crypto: SocialCryptoStore;
  history: Pick<SocialHistoryStore, 'owned'>;
}
export interface HandleLinkDestination {
  profile: string;
  source: ArchiveAccess;
  target: ArchiveAccess;
  linkDirectory: string;
  handleDirectory: string;
}
export async function linkedHandleDestination(
  dependencies: HandleLinkDependencies,
  context: SocialContext,
  device: string,
): Promise<HandleLinkDestination | null> {
  const link = await linkedHistoryTarget(
    dependencies,
    context.client,
    context.authority.session,
    device,
  );
  const profile = context.actor.id;
  const directory = await dependencies.crypto.ready(context);
  const { rows } = await context.client.query<{
    private_device: string;
    record: ArchiveAccess;
  }>(
    `SELECT d.private_device,a.record FROM hash_talk.social_devices d JOIN openmls_pilot.handle_archive_access a ON a.profile_id=d.profile_id AND a.device_id=d.device_id WHERE d.profile_id=$1 AND d.private_device=ANY($2::uuid[])`,
    [profile, [context.authority.session.deviceId, device]],
  );
  const source = rows.find(
    (row) => row.private_device === context.authority.session.deviceId,
  )?.record;
  const target = rows.find((row) => row.private_device === device)?.record;
  if (
    !source ||
    !target ||
    ![source, target].every(({ body }) =>
      directory.devices.some(({ id }) => id === body.deviceId),
    )
  )
    return null;
  return {
    profile,
    source,
    target,
    linkDirectory: link.linkDirectory,
    handleDirectory: await eventHash(directory),
  };
}
async function page(
  dependencies: HandleLinkDependencies,
  context: SocialContext,
  input: { device: string; after: string },
) {
  const dest = await linkedHandleDestination(
    dependencies,
    context,
    input.device,
  );
  if (!dest) return { items: [], next: null, material: null };
  const account = context.authority.session.accountId,
    profile = dest.profile;
  const { rows } = await context.client.query<{
    id: string;
    hash: string;
    sequence: string;
    body: unknown;
    sender: string;
    recipient: string;
    linked: HandleLinkGrant | null;
    received: boolean;
  }>(
    `SELECT m.id,m.hash,m.sequence::text,m.body,m.sender,m.recipient,source.record AS linked,EXISTS(SELECT 1 FROM hash_talk.social_receipts r WHERE r.message_id=m.id AND r.profile_id=$1 AND r.device_id=$6 AND r.received) AS received FROM hash_talk.social_messages m LEFT JOIN openmls_pilot.handle_link_grants source ON source.message_id=m.id AND source.profile_id=$1 AND source.device_id=$4 WHERE (m.sender=$1 OR m.recipient=$1) AND m.sequence>$2 AND m.body->>'version'='2' AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE r.account_id=$3 AND r.kind='dm-message' AND (r.id=m.id OR r.id::text=m.body->'relation'->>'id')) AND NOT EXISTS(SELECT 1 FROM openmls_pilot.handle_link_grants g WHERE g.message_id=m.id AND g.profile_id=$1 AND g.device_id=$5) AND NOT (m.body->'protected'->'manifest'->'grants' @> jsonb_build_array(jsonb_build_object('accountId',$1::text,'deviceId',$5::text))) ORDER BY m.sequence LIMIT 16`,
    [
      profile,
      input.after,
      account,
      dest.source.body.deviceId,
      dest.target.body.deviceId,
      context.authority.session.deviceId,
    ],
  );
  const peers = rows.map((row) =>
    row.sender === profile ? row.recipient : row.sender,
  );
  const allowed = await dependencies.social.deliveryBatch(context, [
    ...new Set(peers),
  ]);
  const items = [];
  for (const row of rows) {
    if (
      !row.received &&
      !allowed.has(row.sender === profile ? row.recipient : row.sender)
    )
      continue;
    const packet = protectedHandlePacket(row.body);
    const { manifest, archive, envelopes } = packet.protected;
    const position = manifest.grants.findIndex(
      ({ accountId, deviceId }) =>
        accountId === profile && deviceId === dest.source.body.deviceId,
    );
    items.push({
      id: row.id,
      hash: row.hash,
      manifest,
      archive,
      envelope: row.linked?.envelope ?? envelopes[position] ?? null,
      linked: row.linked !== null,
    });
  }
  return {
    material: dest,
    items,
    next: rows.length === 16 ? rows.at(-1)!.sequence : null,
  };
}
async function verifyGrant(
  dependencies: HandleLinkDependencies,
  context: SocialContext,
  dest: HandleLinkDestination,
  grant: HandleLinkGrant,
) {
  const { body, route, envelope, signature } = grant;
  if (
    body.accountId !== dest.profile ||
    body.sourceDevice !== dest.source.body.deviceId ||
    body.targetDevice !== dest.target.body.deviceId ||
    body.linkDirectory !== dest.linkDirectory ||
    route.sourcePrivateDevice !== context.authority.session.deviceId ||
    route.handleDirectory !== dest.handleDirectory ||
    body.keyHash !== (await digest(dest.target.body.archiveKey)) ||
    body.envelopeHash !== (await digest(envelope))
  )
    throw new AccountError(409, 'Linked handle authority changed.');
  if (
    !dependencies.verify(
      base64(dest.source.body.signingKey, pilotPublicKeyBytes),
      handleLinkStatement(route, body),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(403, 'Linked handle grant signature rejected.');
}
async function publish(
  dependencies: HandleLinkDependencies,
  authority: ContactAuthority,
  grant: HandleLinkGrant,
) {
  const { body, route } = grant;
  return dependencies.social.withMessageMutation(
    authority,
    body.message,
    async (context) => {
      const dest = await linkedHandleDestination(
        dependencies,
        context,
        route.targetPrivateDevice,
      );
      if (!dest)
        throw new AccountError(409, 'Linked handle device is unavailable.');
      await verifyGrant(dependencies, context, dest, grant);
      const row = await dependencies.history.owned(
        context.client,
        authority,
        body.message,
      );
      if (
        row.body.kind === 'deleted' ||
        row.body.version !== 2 ||
        row.hash !== body.messageHash
      )
        throw new AccountError(409, 'Linked handle message changed.');
      const added = await context.client.query<{ charge: number }>(
        `INSERT INTO openmls_pilot.handle_link_grants(message_id,profile_id,device_id,record) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING octet_length(record::text)+512 AS charge`,
        [body.message, body.accountId, body.targetDevice, grant],
      );
      if (added.rowCount) {
        await context.client.query(
          `UPDATE hash_talk.social_messages SET charge=charge+$3,sender_charge=sender_charge+CASE WHEN sender=$2 THEN $3 ELSE 0 END,recipient_charge=recipient_charge+CASE WHEN recipient=$2 THEN $3 ELSE 0 END WHERE id=$1`,
          [body.message, body.accountId, added.rows[0]!.charge],
        );
        await dependencies.social.limits(context, [row.sender, row.recipient]);
      }
      return { status: 'saved' };
    },
  );
}
export function createHandleLinkOperations(
  dependencies: HandleLinkDependencies,
) {
  return (session: AccountSession, data: Record<string, unknown>) => {
    const authority = { session, directory: fingerprint(data['directory']) };
    if (data['operation'] === 'protected-link-handle-directory') {
      keys(data, ['operation', 'directory', 'after']);
      const after = data['after'];
      if (
        typeof after !== 'number' ||
        !Number.isSafeInteger(after) ||
        after < 0 ||
        after > 128
      )
        throw new AccountError(400, 'Invalid handle directory cursor.');
      return dependencies.crypto.directory(authority, { peer: null, after });
    }
    if (data['operation'] === 'protected-link-handle-page') {
      keys(data, ['operation', 'directory', 'device', 'after']);
      const after = data['after'];
      if (typeof after !== 'string' || !/^\d{1,16}$/u.test(after))
        throw new AccountError(400, 'Invalid handle link cursor.');
      return dependencies.social.withOptionalActorRead(authority, (context) =>
        context
          ? page(dependencies, context, { device: uuid(data['device']), after })
          : Promise.resolve({ material: null, items: [], next: null }),
      );
    }
    if (data['operation'] === 'protected-link-handle-publish') {
      keys(data, ['operation', 'directory', 'grant']);
      return publish(dependencies, authority, handleLinkGrant(data['grant']));
    }
    throw new AccountError(404, 'Linked handle operation unavailable.');
  };
}
export function isHandleLinkOperation(operation: unknown): boolean {
  return (
    operation === 'protected-link-handle-directory' ||
    operation === 'protected-link-handle-page' ||
    operation === 'protected-link-handle-publish'
  );
}

export async function cleanLinkedHandleGrants(
  client: PoolClient,
  profile: string,
  id: string,
): Promise<void> {
  await client.query(
    `WITH removed AS (DELETE FROM openmls_pilot.handle_link_grants WHERE message_id=$1 AND profile_id=$2 RETURNING octet_length(record::text)+512 AS charge), total AS (SELECT sum(charge)::bigint AS bytes FROM removed) UPDATE hash_talk.social_messages SET charge=charge-total.bytes FROM total WHERE id=$1 AND total.bytes>0`,
    [id, profile],
  );
}
