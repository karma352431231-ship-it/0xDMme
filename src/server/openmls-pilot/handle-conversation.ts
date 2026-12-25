import { handleLinkGrant } from '../../shared/openmls-pilot/handle-link-history.ts';
import type { PoolClient } from 'pg';
import {
  AccountError,
  base64,
  keys,
  uuid,
} from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { digest, eventHash, fingerprint } from '../../shared/devices/index.ts';
import type { DirectoryEvent } from '../../shared/devices/index.ts';
import { archiveDeviceId } from '../../shared/openmls-pilot/archive-access.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { PilotSignatureVerifier } from '../../shared/openmls-pilot/device-binding.ts';
import {
  pilotPublicKeyBytes,
  pilotSignatureBytes,
} from '../../shared/openmls-pilot/index.ts';
import {
  matchesLiveAudience,
  protectedDeliveryHash,
  protectedDeliveryStatement,
  protectedPublication,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import type {
  ProtectedManifest,
  ProtectedOpeningManifest,
  ProtectedPublication,
} from '../../shared/openmls-pilot/protected-delivery.ts';
import { liveRosterMember } from '../../shared/openmls-pilot/live-delivery.ts';
import type { RecoveryCodeProof } from '../../shared/openmls-pilot/recovery-code.ts';
import {
  handlePacket,
  protectedHandlePacket,
} from '../../shared/social-dm/index.ts';
import type { ProtectedHandlePacket } from '../../shared/social-dm/index.ts';
import {
  admitSocialAction,
  attachProtectedHandleOnce,
} from '../database/index.ts';
import type {
  SocialContext,
  SocialCryptoStore,
  SocialDmStore,
  SocialHistoryStore,
  SocialMediaStore,
} from '../database/index.ts';
import { privateRecovery } from './handle-identity.ts';
import { refillHandlePackages } from './handle-packages.ts';
import { requireProtectedRecipients } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';
import {
  availableLivePackages,
  claimLivePackages,
} from './live-package-store.ts';
import { verifyProtectedPayload } from './protected-delivery.ts';

interface HandleDependencies {
  accounts: ProtectedAccounts;
  social: SocialDmStore;
  crypto: SocialCryptoStore;
  history: Pick<SocialHistoryStore, 'owned' | 'received'>;
  media: Pick<SocialMediaStore, 'admit'>;
  verifier: PilotSignatureVerifier;
}
const stale = () =>
  new AccountError(
    409,
    'Protected handle send authority changed.',
    'stale-send-material',
  );
function cursor(input: unknown): string | null {
  if (input === null) return null;
  if (typeof input !== 'string' || !/^\d{1,16}$/u.test(input))
    throw new AccountError(400, 'Invalid protected handle cursor.');
  return input;
}
/** The handle devices that can receive their own copy now; the handle's account
 * key opens the same message on the others later. */
async function activeAccess(client: PoolClient, directory: DirectoryEvent) {
  const { rows } = await client.query<{ record: ArchiveAccess }>(
    'SELECT record FROM hash_talk.protected_handle_archive_access WHERE profile_id=$1 AND device_id=ANY($2::uuid[]) ORDER BY device_id',
    [directory.accountId, directory.devices.map(({ id }) => id)],
  );
  return rows.map(({ record }) => record);
}
async function participant(
  dependencies: HandleDependencies,
  context: SocialContext,
  profile: string,
) {
  const directory = await dependencies.crypto.ready(context, profile);
  const { rows } = await context.client.query<{ proof: RecoveryCodeProof }>(
    "SELECT record->'proof' AS proof FROM hash_talk.protected_handle_identities WHERE profile_id=$1",
    [profile],
  );
  if (!rows[0]) throw stale();
  return {
    directory,
    head: await eventHash(directory),
    access: await activeAccess(context.client, directory),
    proof: rows[0].proof,
  };
}
async function ownHandle(
  dependencies: HandleDependencies,
  context: SocialContext,
  expected: string,
) {
  await privateRecovery(context);
  const directory = await dependencies.crypto.ready(context);
  const alias = await dependencies.crypto.ownDevice(context);
  if ((await eventHash(directory)) !== expected) throw stale();
  return { directory, alias };
}
async function material(
  dependencies: HandleDependencies,
  context: SocialContext,
  peer: string,
) {
  await dependencies.social.requireConversation(context, peer);
  requireProtectedRecipients(dependencies.accounts, [
    await dependencies.social.accountOf(context, peer),
  ]);
  const sender = await participant(dependencies, context, context.actor.id);
  const recipient = await participant(dependencies, context, peer);
  const packages = await availableLivePackages(context.client, {
    namespace: 'handle',
    access: [...sender.access, ...recipient.access],
    heads: new Map([
      [context.actor.id, sender.head],
      [peer, recipient.head],
    ]),
  });
  return {
    sender: sender.access,
    recipient: recipient.access,
    packages: packages.map(({ record }) => record),
    recovery: { sender: sender.proof, recipient: recipient.proof },
  };
}
async function checkGrants(
  dependencies: HandleDependencies,
  context: SocialContext,
  manifest: ProtectedManifest,
) {
  const { scope } = manifest;
  const sender = await participant(dependencies, context, context.actor.id);
  const recipient = await participant(
    dependencies,
    context,
    scope.recipientAccount,
  );
  if (
    sender.head !== manifest.senderDirectory ||
    recipient.head !== manifest.recipientDirectory
  )
    throw stale();
  const access = [...sender.access, ...recipient.access];
  const expected = new Map(
    await Promise.all(
      access.map(
        async ({ body }) =>
          [archiveDeviceId(body), await digest(body.archiveKey)] as const,
      ),
    ),
  );
  if (
    expected.size !== manifest.grants.length ||
    manifest.grants.some(
      (grant) => expected.get(archiveDeviceId(grant)) !== grant.keyHash,
    )
  )
    throw stale();
  return { access, sender, recipient };
}
async function openingFor(
  client: PoolClient,
  manifest: ProtectedManifest,
): Promise<ProtectedOpeningManifest | undefined> {
  if (manifest.version === 1) return;
  if (manifest.version === 2) return manifest;
  const { rows } = await client.query<{ manifest: ProtectedOpeningManifest }>(
    `SELECT body->'protected'->'manifest' AS manifest FROM hash_talk.social_messages WHERE id=$1 AND hash=$2 AND body->>'version'='2' AND body->'protected'->'manifest'->>'version'='2'`,
    [manifest.opening.id, manifest.opening.hash],
  );
  const opening = rows[0]?.manifest;
  return opening && matchesLiveAudience(opening, manifest)
    ? opening
    : undefined;
}
async function verifyOpening(
  client: PoolClient,
  manifest: ProtectedManifest,
  access: ArchiveAccess[],
) {
  if (manifest.version !== 3) return;
  const opening = await openingFor(client, manifest);
  const { senderAccount: accountId, senderDevice: deviceId } = manifest.scope;
  if (!opening || !liveRosterMember(opening.roster, { accountId, deviceId }))
    throw stale();
  const active = new Map(
    access.map(({ body }) => [archiveDeviceId(body), body.signingKey]),
  );
  if (
    opening.roster.members.some(
      (member) => active.get(archiveDeviceId(member)) !== member.signingKey,
    )
  )
    throw stale();
}
async function accepted(
  client: PoolClient,
  profile: string,
  id: string,
  hash: string,
) {
  const { rows } = await client.query<{ sender: string; hash: string }>(
    'SELECT sender,hash FROM hash_talk.social_messages WHERE id=$1',
    [id],
  );
  if (!rows[0]) return false;
  if (rows[0].sender !== profile || rows[0].hash !== hash)
    throw new AccountError(409, 'Handle message identifier already used.');
  return true;
}
async function verifyPublication(
  dependencies: HandleDependencies,
  context: SocialContext,
  publication: ProtectedPublication,
  alias: string,
) {
  const { manifest, signature } = publication;
  if (
    manifest.scope.senderAccount !== context.actor.id ||
    manifest.scope.senderDevice !== alias
  )
    throw new AccountError(403, 'Protected handle sender scope differs.');
  const hash = await protectedDeliveryHash(manifest);
  const material = await checkGrants(dependencies, context, manifest);
  const key = material.sender.access.find(({ body }) => body.deviceId === alias)
    ?.body.signingKey;
  if (
    !key ||
    !dependencies.verifier(
      base64(key, pilotPublicKeyBytes),
      protectedDeliveryStatement(hash),
      base64(signature, pilotSignatureBytes),
    )
  )
    throw new AccountError(
      403,
      'Protected handle publication signature rejected.',
    );
  await verifyProtectedPayload(publication);
  await verifyOpening(context.client, manifest, material.access);
  return { hash, material };
}
async function publish(
  dependencies: HandleDependencies,
  context: SocialContext,
  publication: ProtectedPublication,
  alias: string,
) {
  const { manifest } = publication;
  const { scope } = manifest;
  const hash = await protectedDeliveryHash(manifest);
  if (await accepted(context.client, context.actor.id, scope.id, hash))
    return { hash };
  await dependencies.social.requireConversation(
    context,
    scope.recipientAccount,
  );
  if (Boolean(publication.media) !== Boolean(manifest.socialMedia))
    throw new AccountError(400, 'Protected handle content scope differs.');
  const verified = await verifyPublication(
    dependencies,
    context,
    publication,
    alias,
  );
  const { sender, recipient, access } = verified.material;
  const packet = handlePacket(publication, {
    senderRevision: sender.directory.revision,
    recipientRevision: recipient.directory.revision,
    acceptedAt: Date.now(),
    ...(publication.live
      ? { liveHash: await digest(publication.live.message) }
      : {}),
  });
  await admitSocialAction(context, packet);
  if (publication.media) await dependencies.media.admit(context.client, packet);
  if (manifest.viewOnceHash)
    await attachProtectedHandleOnce(
      context.client,
      manifest,
      await digest(recipient.proof.reference.archiveKey),
    );
  const serialized = JSON.stringify(packet),
    charge = Buffer.byteLength(serialized) + 512;
  const inserted = await context.client.query(
    `INSERT INTO hash_talk.social_messages(id,sender,recipient,hash,body,charge,sender_charge,recipient_charge) VALUES($1,$2,$3,$4,$5::jsonb,$6,$6,$6) ON CONFLICT DO NOTHING RETURNING id`,
    [packet.id, packet.sender, packet.recipient, hash, serialized, charge],
  );
  if (!inserted.rowCount) {
    if (await accepted(context.client, context.actor.id, scope.id, hash))
      return { hash };
    throw new AccountError(
      409,
      'Protected handle MLS packet was already used.',
    );
  }
  await context.client.query(
    'INSERT INTO hash_talk.social_receipts(message_id,profile_id,device_id,received) VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING',
    [packet.id, packet.sender, context.authority.session.deviceId],
  );
  if (manifest.version === 2)
    await claimLivePackages(context.client, {
      opening: manifest,
      access,
      namespace: 'handle',
    });
  await dependencies.social.limits(context, [packet.sender, packet.recipient]);
  await dependencies.social.changed(context, [packet.sender, packet.recipient]);
  return { hash };
}
function envelopeFor(
  packet: ProtectedHandlePacket,
  profile: string,
  alias: string,
) {
  const index = packet.protected.manifest.grants.findIndex(
    (grant) => grant.accountId === profile && grant.deviceId === alias,
  );
  return index < 0 ? null : packet.protected.envelopes[index]!;
}
async function thread(
  dependencies: HandleDependencies,
  context: SocialContext,
  input: {
    peer: string;
    before: string | null;
    message: string | null;
    alias: string;
  },
) {
  const { peer, before, message, alias } = input;
  const profile = context.actor.id,
    account = context.authority.session.accountId,
    device = context.authority.session.deviceId;
  const allowed = (
    await dependencies.social.deliveryBatch(context, [peer])
  ).has(peer);
  const { rows } = await context.client.query<{
    body: unknown;
    sequence: string;
    sender_access: ArchiveAccess;
    received: boolean;
    recipient_received: boolean;
    handle_link: unknown;
    link_source: ArchiveAccess | null;
  }>(
    `WITH candidates AS (SELECT m.* FROM hash_talk.social_messages m WHERE ((m.sender=$1 AND m.recipient=$2) OR (m.sender=$2 AND m.recipient=$1)) AND m.body->>'version'='2' AND ($3::bigint IS NULL OR m.sequence<$3) AND ($4::uuid IS NULL OR m.id=$4) AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE account_id=$5 AND kind='dm-message' AND (r.id=m.id OR r.id::text=m.body->'relation'->>'id')) AND ($7 OR EXISTS(SELECT 1 FROM hash_talk.social_receipts r WHERE message_id=m.id AND profile_id=$1 AND device_id=$6 AND received)) ORDER BY m.sequence DESC LIMIT 17), bounded AS (SELECT *,sum(charge) OVER(ORDER BY sequence DESC) AS total,row_number() OVER(ORDER BY sequence DESC) AS position FROM candidates) SELECT m.body,m.sequence::text,a.record AS sender_access,l.record AS handle_link,source.record AS link_source,EXISTS(SELECT 1 FROM hash_talk.social_receipts r WHERE message_id=m.id AND profile_id=$1 AND device_id=$6 AND received) AS received,EXISTS(SELECT 1 FROM hash_talk.social_receipts r WHERE message_id=m.id AND profile_id=m.recipient AND received) AS recipient_received FROM bounded m JOIN hash_talk.protected_handle_archive_access a ON a.profile_id=m.sender AND a.device_id=(m.body->>'deviceId')::uuid LEFT JOIN hash_talk.protected_handle_link_grants l ON l.message_id=m.id AND l.profile_id=$1 AND l.device_id=$8 LEFT JOIN hash_talk.protected_handle_archive_access source ON source.profile_id=$1 AND source.device_id=(l.record->'body'->>'sourceDevice')::uuid WHERE m.position<=16 AND (m.total<=8000000 OR m.position=1) ORDER BY m.sequence DESC LIMIT 16`,
    [profile, peer, before, message, account, device, allowed, alias],
  );
  const items = rows.map((row) => {
    const packet = protectedHandlePacket(row.body);
    const { manifest, archive, signature, media, body } = packet.protected;
    return {
      sequence: row.sequence,
      accepted_at: new Date(packet.acceptedAt).toISOString(),
      manifest,
      archive,
      signature,
      ...(media ? { media } : {}),
      ...(body ? { body } : {}),
      sender_access: row.sender_access,
      envelope:
        envelopeFor(packet, profile, alias) ??
        (row.handle_link ? handleLinkGrant(row.handle_link).envelope : null),
      handle_link: row.handle_link,
      link_source: row.link_source,
      received: row.received,
      recipient_received: row.recipient_received,
    };
  });
  return { items, next: rows.length === 16 ? rows.at(-1)!.sequence : null };
}
async function delivery(
  dependencies: HandleDependencies,
  context: SocialContext,
  id: string,
  alias: string,
) {
  const row = await dependencies.history.owned(
    context.client,
    context.authority,
    id,
  );
  if (row.body.kind === 'deleted' || row.body.version !== 2)
    throw new AccountError(404, 'Protected handle message unavailable.');
  const packet = protectedHandlePacket(row.body);
  const envelope = envelopeFor(packet, context.actor.id, alias);
  if (!envelope)
    throw new AccountError(404, 'Protected handle device grant unavailable.');
  const { manifest, archive, signature, media, body, live } = packet.protected;
  const copy = {
    manifest,
    archive,
    signature,
    ...(media ? { media } : {}),
    ...(body ? { body } : {}),
  };
  const opening = await openingFor(context.client, copy.manifest);
  return {
    ...copy,
    envelope,
    ...(live &&
    opening &&
    liveRosterMember(opening.roster, {
      accountId: context.actor.id,
      deviceId: alias,
    })
      ? { live }
      : {}),
  };
}
async function receipt(context: SocialContext, peer: string, id: string) {
  const { rows } = await context.client.query<{ hash: string }>(
    'SELECT hash FROM hash_talk.social_messages WHERE id=$1 AND sender=$2 AND recipient=$3',
    [id, context.actor.id, peer],
  );
  return { hash: rows[0]?.hash ?? null };
}

export function isHandleConversationOperation(operation: unknown): boolean {
  return [
    'handle-protected-material',
    'handle-protected-pool',
    'handle-protected-publish',
    'handle-protected-thread',
    'handle-protected-delivery',
    'handle-protected-receipt',
    'handle-protected-ack',
  ].includes(String(operation));
}
export function createHandleConversationOperations(
  dependencies: HandleDependencies,
) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const authority = { session, directory: fingerprint(data['directory']) };
    const head = fingerprint(data['handleDirectory']);
    const base = ['operation', 'directory', 'handleDirectory'];
    const { social } = dependencies;
    switch (data['operation']) {
      case 'handle-protected-pool':
        keys(data, [...base, 'known', 'bindings']);
        return social.withActor(authority, (context) =>
          refillHandlePackages(dependencies, context, data),
        );
      case 'handle-protected-material':
        keys(data, [...base, 'peer']);
        return social.withConversationAuthority(
          authority,
          uuid(data['peer']),
          async (context) => {
            await ownHandle(dependencies, context, head);
            return material(dependencies, context, uuid(data['peer']));
          },
        );
      case 'handle-protected-publish': {
        keys(data, [...base, 'publication']);
        const publication = protectedPublication(data['publication']);
        return social.withConversationAuthority(
          authority,
          publication.manifest.scope.recipientAccount,
          async (context) =>
            publish(
              dependencies,
              context,
              publication,
              (await ownHandle(dependencies, context, head)).alias,
            ),
        );
      }
      case 'handle-protected-thread':
        keys(data, [
          ...base,
          'peer',
          'before',
          ...(Object.hasOwn(data, 'message') ? ['message'] : []),
        ]);
        return social.withConversationAuthority(
          authority,
          uuid(data['peer']),
          async (context) =>
            thread(dependencies, context, {
              peer: uuid(data['peer']),
              before: cursor(data['before']),
              message:
                data['message'] === undefined ? null : uuid(data['message']),
              alias: (await ownHandle(dependencies, context, head)).alias,
            }),
        );
      case 'handle-protected-delivery':
        keys(data, [...base, 'id']);
        return social.withActorRead(authority, async (context) =>
          delivery(
            dependencies,
            context,
            uuid(data['id']),
            (await ownHandle(dependencies, context, head)).alias,
          ),
        );
      case 'handle-protected-receipt':
        keys(data, [...base, 'peer', 'id']);
        return social.withActorRead(authority, async (context) => {
          await ownHandle(dependencies, context, head);
          return receipt(context, uuid(data['peer']), uuid(data['id']));
        });
      case 'handle-protected-ack':
        keys(data, [...base, 'id', 'hash']);
        await social.withActorRead(authority, (context) =>
          ownHandle(dependencies, context, head),
        );
        await dependencies.history.received(authority, [
          { id: uuid(data['id']), hash: fingerprint(data['hash']) },
        ]);
        return { status: 'received' };
      default:
        throw new AccountError(404, 'Protected handle operation unavailable.');
    }
  };
}
