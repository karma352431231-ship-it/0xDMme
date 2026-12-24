import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type {
  AttachmentStore,
  ProtectedBackupCleanup,
} from '../database/index.ts';
import { removeProtectedDirectOnce } from '../database/index.ts';
import { discardProtectedCopies } from './removal.ts';
import type { ContactAuthority, ContactStore } from '../database/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import type { ProtectedBackupItem } from '../../shared/openmls-pilot/backup.ts';

/** Enumerate the account's accepted and still readable copies without decrypting or collecting any other account's history. */
export function protectedBackupPage(
  contacts: Pick<ContactStore, 'withMessageRead' | 'messageDeliveryBatch'>,
  authority: ContactAuthority,
  after: string,
) {
  const account = authority.session.accountId;
  const limit = 16;
  return contacts.withMessageRead(authority, async (client) => {
    const enrolled = await client.query(
      'SELECT 1 FROM openmls_pilot.devices WHERE account_id=$1 AND device_id=$2',
      [account, authority.session.deviceId],
    );
    if (!enrolled.rowCount)
      throw new AccountError(403, 'Protected device is unauthorized.');
    const { rows } = await client.query<{
      id: string;
      hash: string;
      sender: string;
      peer: string;
      sequence: string;
      bytes: string;
      kind: 'text' | 'attachment' | 'profile';
      relation: MessageRelation | null;
      received: boolean;
    }>(
      `SELECT m.id,m.hash,m.sender,CASE WHEN m.sender=$1 THEN m.recipient ELSE m.sender END AS peer,m.sequence::text,m.charge::text AS bytes,CASE WHEN m.copy ? 'media' THEN 'attachment' WHEN m.copy->'manifest'->>'bodyKind'='profile' THEN 'profile' ELSE 'text' END AS kind,m.copy->'manifest'->'relation' AS relation,EXISTS(SELECT 1 FROM openmls_pilot.protected_grants g WHERE g.message_id=m.id AND g.account_id=$1 AND g.received) AS received
    FROM openmls_pilot.protected_deliveries m WHERE (m.sender=$1 OR m.recipient=$1) AND m.sequence>$2 AND m.deletion IS NULL AND NOT EXISTS(SELECT 1 FROM hash_talk.personal_removals r WHERE r.account_id=$1 AND r.kind='message' AND (r.id=m.id OR r.id::text=m.copy->'manifest'->'relation'->>'id')) ORDER BY m.sequence LIMIT $3`,
      [account, after, limit],
    );
    const peers = [...new Set(rows.map(({ peer }) => peer))];
    const allowed = peers.length
      ? await contacts.messageDeliveryBatch(client, account, peers)
      : new Set<string>();
    const items: ProtectedBackupItem[] = rows
      .filter(
        (row) =>
          row.sender === account || row.received || allowed.has(row.peer),
      )
      .map((row) => ({
        id: row.id,
        hash: row.hash,
        sender: row.sender,
        peer: row.peer,
        sequence: Number(row.sequence),
        bytes: Number(row.bytes),
        kind: row.kind,
        ...(row.relation ? { relation: row.relation } : {}),
      }));
    return {
      items,
      next: rows.length === limit ? rows.at(-1)!.sequence : null,
    };
  });
}

interface Target {
  id: string;
  hash: string;
  sender: string;
  recipient: string;
  removed: boolean;
  once: boolean;
}

async function selected(client: PoolClient, account: string, ids: string[]) {
  if (!ids.length) return [];
  const { rows } = await client.query<
    Pick<Target, 'id' | 'sender' | 'recipient'>
  >(
    `SELECT id,sender,recipient FROM openmls_pilot.protected_deliveries WHERE id=ANY($1::uuid[]) AND (sender=$2 OR recipient=$2)`,
    [ids, account],
  );
  return rows;
}

/** Personal cleanup shares the native signed receipt and participant transaction. */
export function protectedBackupCleanup(
  attachments: Pick<AttachmentStore, 'markAcceptedForDeletion'> | undefined,
): ProtectedBackupCleanup {
  return {
    participants: async (client, account, ids) =>
      (await selected(client, account, ids)).flatMap(
        ({ sender, recipient }) => [sender, recipient],
      ),
    targets: async (client, account, ids) =>
      new Set((await selected(client, account, ids)).map(({ id }) => id)),
    async clean(client, account, item) {
      const { rows } = await client.query<Target>(
        `SELECT id,hash,sender,recipient,deletion IS NOT NULL AS removed,copy->'manifest' ? 'viewOnceHash' AS once FROM openmls_pilot.protected_deliveries WHERE id=$1 AND (sender=$2 OR recipient=$2) FOR UPDATE`,
        [item.id, account],
      );
      const target = rows[0];
      if (!target || target.hash !== item.hash || target.removed)
        throw new AccountError(
          409,
          'Protected message missing or does not match.',
        );
      if (target.once && target.recipient === account)
        await removeProtectedDirectOnce(client, target);
      await client.query(
        `WITH affected AS (SELECT id FROM openmls_pilot.protected_deliveries WHERE id=$1 OR copy->'manifest'->'relation'->>'id'=$1::text), removed AS (DELETE FROM openmls_pilot.protected_grants g USING affected a WHERE g.message_id=a.id AND g.account_id=$2 RETURNING g.message_id,octet_length(g.envelope)+coalesce(octet_length(g.link_proof::text),0)+256 AS bytes), charges AS (SELECT message_id,sum(bytes) AS bytes FROM removed GROUP BY message_id) UPDATE openmls_pilot.protected_deliveries m SET sender_charge=CASE WHEN sender=$2 THEN 0 ELSE sender_charge END,recipient_charge=CASE WHEN recipient=$2 THEN 0 ELSE recipient_charge END,charge=charge-coalesce(charges.bytes,0) FROM affected LEFT JOIN charges ON charges.message_id=affected.id WHERE m.id=affected.id`,
        [item.id, account],
      );
      // The root envelope and signed manifest remain immutable while the peer
      // retains the message. Only the removed device grants release global
      // charge at this stage; the signed copy is collected after both receipts.
      return 0;
    },
    async collect(client, id, proof) {
      const { rows } = await client.query<Target>(
        `SELECT id,hash,sender,recipient FROM openmls_pilot.protected_deliveries m WHERE id=$1 AND deletion IS NULL AND (SELECT count(*) FROM hash_talk.personal_removals r WHERE r.kind='message' AND r.id=m.id AND r.account_id IN(m.sender,m.recipient))=2`,
        [id],
      );
      if (rows[0])
        await discardProtectedCopies(client, rows[0], proof, attachments);
    },
  };
}
