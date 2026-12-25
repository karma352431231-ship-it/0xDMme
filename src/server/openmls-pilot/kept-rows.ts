import { AccountError } from '../../shared/account/index.ts';
import type { ContactAuthority, ContactStore } from '../database/index.ts';

/** Which of the rows a device kept are still shown to its account, without
 * any content. A deleted or personally removed message is simply not named, so
 * a device can open its kept pages at once and leave out only those rows. */
export function presentProtectedRows(
  contacts: Pick<ContactStore, 'withMessageRead'>,
  authority: ContactAuthority,
  rows: readonly string[],
) {
  const { accountId, deviceId } = authority.session;
  return contacts.withMessageRead(authority, async (client) => {
    const enrolled = await client.query(
      'SELECT 1 FROM hash_talk.protected_devices WHERE account_id=$1 AND device_id=$2',
      [accountId, deviceId],
    );
    if (!enrolled.rowCount)
      throw new AccountError(403, 'Protected device is unauthorized.');
    const { rows: present } = await client.query<{ id: string }>(
      `SELECT m.id::text FROM hash_talk.protected_deliveries m
       WHERE m.id=ANY($2::uuid[]) AND m.deletion IS NULL
         AND (m.sender=$1 OR (m.recipient=$1 AND m.recipient_received))
         AND NOT EXISTS (SELECT 1 FROM hash_talk.personal_removals removed
           WHERE removed.account_id=$1 AND removed.kind='message'
           AND (removed.id=m.id OR removed.id::text=m.copy->'manifest'->'relation'->>'id'))
         AND NOT EXISTS (SELECT 1 FROM hash_talk.protected_deliveries parent
           WHERE m.copy->'manifest' ? 'relation'
           AND parent.id::text=m.copy->'manifest'->'relation'->>'id'
           AND parent.deletion IS NOT NULL)`,
      [accountId, rows],
    );
    return { present: present.map(({ id }) => id) };
  });
}
