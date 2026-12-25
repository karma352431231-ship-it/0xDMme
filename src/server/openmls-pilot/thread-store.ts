import { createHash } from 'node:crypto';
import type { ProtectedBodyBlock } from '../../shared/openmls-pilot/body.ts';
import { AccountError } from '../../shared/account/index.ts';
import type { ArchiveAccess } from '../../shared/openmls-pilot/archive-access.ts';
import type { EncodedConversationArchive } from '../../shared/openmls-pilot/index.ts';
import type { ProtectedManifest } from '../../shared/openmls-pilot/protected-delivery.ts';
import type { ProtectedMediaBlock } from '../../shared/openmls-pilot/media.ts';
import type { ContactAuthority, ContactStore } from '../database/index.ts';

const pageSize = 16;

interface ThreadRow {
  sequence: string;
  page_member?: boolean;
  accepted_at: Date;
  manifest: ProtectedManifest;
  archive: EncodedConversationArchive;
  signature: string;
  media: ProtectedMediaBlock | null;
  body: ProtectedBodyBlock | null;
  candidate_count: number;
  sender_access: ArchiveAccess;
  envelope: string | null;
  link_proof: unknown;
  link_source: ArchiveAccess | null;
  received: boolean;
  recipient_received: boolean;
}

/** The existing direct-chat contact and device authority scopes a protected page. */
export function readProtectedThread(
  contacts: Pick<
    ContactStore,
    'withMessageParticipants' | 'messageDeliveryAllowed'
  >,
  input: {
    authority: ContactAuthority;
    peer: string;
    before: string | null;
    message?: string;
    profileOnly?: boolean;
    /** One conversation-list row: the newest message with its edits. */
    latest?: boolean;
    /** Only the fingerprint of the latest page, for a copy kept on the device. */
    head?: boolean;
  },
) {
  const { authority, peer, before, message, profileOnly, latest } = input;
  const whole = before === null && !message && !profileOnly && !latest;
  if (input.head && !whole)
    throw new AccountError(400, 'Invalid protected page head.');
  const { accountId, deviceId } = authority.session;
  if (peer === accountId)
    throw new AccountError(400, 'Invalid direct conversation.');
  return contacts.withMessageParticipants(
    authority,
    () => Promise.resolve(peer),
    async (client) => {
      const entitled = await client.query(
        'SELECT 1 FROM hash_talk.protected_devices WHERE account_id = $1 AND device_id = $2',
        [accountId, deviceId],
      );
      if (!entitled.rowCount)
        throw new AccountError(403, 'Experimental device is unauthorized.');
      const allowed = await contacts.messageDeliveryAllowed(
        client,
        accountId,
        peer,
      );
      const { rows } = await client.query<ThreadRow>(
        `WITH eligible AS NOT MATERIALIZED (
           SELECT m.* FROM hash_talk.protected_deliveries m
           WHERE ((m.sender=$1 AND m.recipient=$3) OR (m.sender=$3 AND m.recipient=$1))
             AND m.deletion IS NULL
             AND ($7::uuid IS NOT NULL OR CASE WHEN $8 THEN m.id=(SELECT latest.id FROM hash_talk.protected_deliveries latest WHERE latest.sender=$3 AND latest.recipient=$1 AND latest.kind='profile' ORDER BY latest.sequence DESC LIMIT 1) ELSE m.kind<>'profile' END)
             AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals removed
               WHERE removed.account_id=$1 AND removed.kind='message'
               AND (removed.id=m.id OR removed.id::text=m.copy->'manifest'->'relation'->>'id'))
             AND (m.sender=$1 OR $5 OR m.recipient_received)
         ), candidates AS (
           SELECT id,sequence,charge FROM eligible WHERE ($4::bigint IS NULL OR sequence<$4) AND ($7::uuid IS NULL OR id=$7) ORDER BY sequence DESC LIMIT $6+1
         ), related AS (
           SELECT DISTINCT ON (m.copy->'manifest'->'relation'->>'id',m.copy->'manifest'->'relation'->>'type',m.sender) m.id,parent.id AS parent_id,m.charge
           FROM eligible m JOIN candidates parent ON parent.id::text=m.copy->'manifest'->'relation'->>'id'
           WHERE m.copy->'manifest' ? 'relation' AND $7::uuid IS NULL
           ORDER BY m.copy->'manifest'->'relation'->>'id',m.copy->'manifest'->'relation'->>'type',m.sender,m.sequence DESC
         ), costs AS (
           SELECT c.id,c.sequence,c.charge+coalesce(sum(r.charge),0) AS charge FROM candidates c LEFT JOIN related r ON r.parent_id=c.id GROUP BY c.id,c.sequence,c.charge
         ), bounded AS (
           SELECT id,sequence,row_number() OVER(ORDER BY sequence DESC) AS position,sum(charge) OVER(ORDER BY sequence DESC) AS bytes FROM costs
         ), page AS (
           SELECT id,sequence FROM bounded WHERE position<=$6 AND (bytes<=12000000 OR position=1)
         ), selected AS (SELECT id FROM page UNION SELECT related.id FROM related JOIN page ON page.id=related.parent_id)
         SELECT m.sequence::text, m.accepted_at, page.id IS NOT NULL AS page_member,
           m.copy->'manifest' AS manifest, m.copy->'archive' AS archive, m.copy->>'signature' AS signature, m.copy->'media' AS media, m.copy->'body' AS body, (SELECT count(*)::integer FROM candidates) AS candidate_count,
           sender.record AS sender_access, target.envelope,target.link_proof,source.record AS link_source, COALESCE(target.received,m.recipient=$1 AND m.recipient_received) AS received,m.recipient_received
         FROM selected JOIN hash_talk.protected_deliveries m ON m.id=selected.id
         LEFT JOIN page ON page.id=m.id
         JOIN hash_talk.protected_archive_access sender ON sender.account_id=m.sender AND sender.device_id=(m.copy->'manifest'->'scope'->>'senderDevice')::uuid
         LEFT JOIN hash_talk.protected_grants target ON target.message_id=m.id AND target.account_id=$1 AND target.device_id=$2
         LEFT JOIN hash_talk.protected_archive_access source ON source.account_id=$1 AND source.device_id=(target.link_proof->'body'->>'sourceDevice')::uuid
         ORDER BY m.sequence DESC`,
        [
          accountId,
          deviceId,
          peer,
          before,
          allowed,
          latest ? 1 : pageSize,
          message ?? null,
          profileOnly ?? false,
        ],
      );
      const page = rows.filter(({ page_member }) => page_member);
      const next =
        page.length < (rows[0]?.candidate_count ?? 0)
          ? page.at(-1)!.sequence
          : null;
      if (input.head) return { head: pageHead(rows, next) };
      return {
        ...(whole ? { head: pageHead(rows, next) } : {}),
        items: rows.map(({ media, body, ...row }) => {
          delete row.page_member;
          const { candidate_count: candidateCount, ...copy } = row;
          if (!Number.isSafeInteger(candidateCount))
            throw new Error('Protected page count differs.');
          return {
            ...copy,
            ...(media ? { media } : {}),
            ...(body ? { body } : {}),
          };
        }),
        next,
      };
    },
  );
}

/** Names exactly which rows the latest page holds. Delivery marks are left out:
 * they change often and the full read that follows always refreshes them. */
function pageHead(rows: readonly ThreadRow[], next: string | null): string {
  const members = rows.map(({ sequence, page_member }) => [
    sequence,
    page_member === true,
  ]);
  return createHash('sha256')
    .update(JSON.stringify([members, next]))
    .digest('hex');
}
