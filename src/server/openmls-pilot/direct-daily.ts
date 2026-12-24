import { AccountError } from '../../shared/account/index.ts';
import type { ProtectedDailyActivity } from '../database/index.ts';

const visible = `m.deletion IS NULL AND NOT (m.copy->'manifest' ? 'relation') AND m.copy->'manifest'->>'bodyKind' IS DISTINCT FROM 'profile'`;
function notRemoved(account: string) {
  return `NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals pr WHERE pr.account_id=${account} AND pr.kind='message' AND pr.id=m.id)`;
}
const pushSource = `SELECT m.id,m.sender AS peer,m.sequence FROM openmls_pilot.protected_deliveries m
 LEFT JOIN hash_talk.conversation_controls cc ON cc.account_id=s.account_id AND cc.peer=m.sender
 WHERE m.recipient=s.account_id AND m.sequence>coalesce(cc.notifications_through,0) AND ${visible} AND NOT m.read_locally
 AND coalesce(cc.muted_until,0)<=(extract(epoch FROM now())*1000)::bigint AND ${notRemoved('s.account_id')}
 AND EXISTS(SELECT 1 FROM hash_talk.contact_relations cr WHERE cr.lo=least(m.sender,m.recipient) AND cr.hi=greatest(m.sender,m.recipient) AND cr.state='approved')`;

export const protectedDailyActivity: ProtectedDailyActivity = {
  pushSource,
  async unread(client, account, peers) {
    const { rows } = await client.query<{ peer: string; unread: number }>(
      `SELECT m.sender AS peer,count(*)::integer AS unread FROM openmls_pilot.protected_deliveries m LEFT JOIN hash_talk.conversation_controls cc ON cc.account_id=$1 AND cc.peer=m.sender WHERE m.recipient=$1 AND m.sender=ANY($2::uuid[]) AND ${visible} AND NOT m.read_locally AND m.sequence>coalesce(cc.notifications_through,0) AND ${notRemoved('$1')} GROUP BY m.sender`,
      [account, peers],
    );
    return new Map(rows.map(({ peer, unread }) => [peer, unread]));
  },
  async dismiss(client, account, peer) {
    const result = await client.query(
      `INSERT INTO hash_talk.conversation_controls(account_id,peer,notifications_through) SELECT $1,$2,m.sequence FROM openmls_pilot.protected_deliveries m WHERE m.recipient=$1 AND m.sender=$2 AND ${visible} AND ${notRemoved('$1')} ORDER BY m.sequence DESC LIMIT 1 ON CONFLICT(account_id,peer) DO UPDATE SET notifications_through=excluded.notifications_through WHERE hash_talk.conversation_controls.notifications_through<excluded.notifications_through`,
      [account, peer],
    );
    return !!result.rowCount;
  },
  async read(client, authority, peer, ids) {
    const account = authority.session.accountId;
    const device = authority.session.deviceId;
    const valid = await client.query(
      `SELECT m.id FROM openmls_pilot.protected_deliveries m WHERE m.recipient=$1 AND m.sender=$2 AND m.id=ANY($3::uuid[]) AND ${visible} AND ${notRemoved('$1')} AND EXISTS(SELECT 1 FROM openmls_pilot.devices d WHERE d.account_id=$1 AND d.device_id=$4) AND (EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$1 AND g.device_id=$4 AND g.received) OR (NOT EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$1 AND g.device_id=$4) AND EXISTS(SELECT 1 FROM openmls_pilot.accounts a WHERE a.account_id=$1 AND a.recovery_proof IS NOT NULL)))`,
      [account, peer, ids, device],
    );
    if (valid.rowCount !== ids.length)
      throw new AccountError(
        409,
        'Read receipt requires messages received and preserved on this device.',
      );
    const updated = await client.query<{ read_epoch: number | null }>(
      `UPDATE openmls_pilot.protected_deliveries m SET read_locally=true,read_epoch=CASE WHEN dc.read_receipts THEN dc.receipt_epoch ELSE NULL END FROM (SELECT 1) root LEFT JOIN hash_talk.daily_controls dc ON dc.account_id=$1 WHERE m.id=ANY($2::uuid[]) AND (NOT m.read_locally OR m.read_epoch IS DISTINCT FROM CASE WHEN dc.read_receipts THEN dc.receipt_epoch ELSE NULL END) RETURNING m.read_epoch`,
      [account, ids],
    );
    return {
      changed: !!updated.rowCount,
      shared: updated.rows.some(({ read_epoch }) => read_epoch !== null),
    };
  },
  async receipts(client, account, ids) {
    const { rows } = await client.query<{ id: string }>(
      `SELECT m.id FROM openmls_pilot.protected_deliveries m JOIN hash_talk.daily_controls dc ON dc.account_id=m.recipient AND dc.read_receipts AND dc.receipt_epoch=m.read_epoch WHERE m.sender=$1 AND m.id=ANY($2::uuid[]) AND ${visible} AND EXISTS(SELECT 1 FROM hash_talk.contact_relations cr WHERE cr.lo=least(m.sender,m.recipient) AND cr.hi=greatest(m.sender,m.recipient) AND cr.state='approved')`,
      [account, ids],
    );
    return rows.map(({ id }) => id);
  },
};
