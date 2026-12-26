import { AccountError } from '../../shared/account/index.ts';
import type { ContactAuthority, ContactStore } from '../database/index.ts';

/** Which message each conversation list row shows, without any content. The
 * revision also moves with edits, so a device rereads only what changed. Both
 * message formats share one order; `newest` says that no message in the other
 * format follows, so the row can be shown before that format is read. */
export function latestProtectedMessages(
  contacts: Pick<ContactStore, 'withMessageRead'>,
  authority: ContactAuthority,
  peers: readonly string[],
) {
  const { accountId, deviceId } = authority.session;
  return contacts.withMessageRead(authority, async (client) => {
    const enrolled = await client.query(
      'SELECT 1 FROM hash_talk.protected_devices WHERE account_id=$1 AND device_id=$2',
      [accountId, deviceId],
    );
    if (!enrolled.rowCount)
      throw new AccountError(403, 'Protected device is unauthorized.');
    const visible = `m.deletion IS NULL AND m.kind<>'profile' AND NOT (m.copy->'manifest' ? 'relation')
      AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE r.account_id=$1 AND r.kind='message' AND r.id=m.id)`;
    const { rows } = await client.query<{
      peer: string;
      id: string;
      revision: string;
      newest: boolean;
    }>(
      `SELECT p.peer,latest.id,greatest(latest.sequence,changed.sequence)::text AS revision,
         NOT EXISTS(SELECT 1 FROM hash_talk.message_packets o
           WHERE o.sequence>latest.sequence AND o.kind<>'profile' AND o.relation IS NULL AND o.body IS NOT NULL
             AND ((o.sender=$1 AND o.recipient=p.peer) OR (o.sender=p.peer AND o.recipient=$1))) AS newest
       FROM unnest($2::uuid[]) AS p(peer)
       CROSS JOIN LATERAL (
         SELECT id,sequence FROM (
           (SELECT m.id,m.sequence FROM hash_talk.protected_deliveries m WHERE m.sender=$1 AND m.recipient=p.peer AND ${visible} ORDER BY m.sequence DESC LIMIT 1)
           UNION ALL
           (SELECT m.id,m.sequence FROM hash_talk.protected_deliveries m WHERE m.sender=p.peer AND m.recipient=$1 AND ${visible} ORDER BY m.sequence DESC LIMIT 1)
         ) either ORDER BY sequence DESC LIMIT 1
       ) latest
       LEFT JOIN LATERAL (
         SELECT max(m.sequence) AS sequence FROM hash_talk.protected_deliveries m
         WHERE m.copy->'manifest'->'relation'->>'id'=latest.id::text AND m.copy->'manifest' ? 'relation' AND m.deletion IS NULL
           AND ((m.sender=$1 AND m.recipient=p.peer) OR (m.sender=p.peer AND m.recipient=$1))
       ) changed ON true
       ORDER BY latest.sequence DESC`,
      [accountId, peers],
    );
    return { items: rows };
  });
}
