import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import { chatFileLimit, partLimit } from '../../shared/attachments/index.ts';
import { fingerprint } from '../../shared/devices/index.ts';
import { integer } from '../../shared/vault/index.ts';
import { readAcceptedAttachmentPart } from '../attachments/index.ts';
import type {
  AttachmentStore,
  ContactAuthority,
  ContactStore,
} from '../database/index.ts';
import { reserveOperationMemory } from '../memory-admission/index.ts';
import type { ObjectStore } from '../object-store/index.ts';

type Contacts = Pick<ContactStore, 'withMessageRead'>;

async function requireProtectedReference(input: {
  contacts: Contacts;
  authority: ContactAuthority;
  message: string;
  id: string;
}): Promise<void> {
  const { contacts, authority, message, id } = input;
  const { accountId, deviceId } = authority.session;
  await contacts.withMessageRead(authority, async (client) => {
    const result = await client.query(
      `SELECT 1 FROM hash_talk.protected_deliveries AS messages
       WHERE messages.id = $1 AND (messages.sender = $2 OR messages.recipient = $2)
         AND EXISTS (SELECT 1 FROM hash_talk.protected_devices
                     WHERE account_id = $2 AND device_id = $3)
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(messages.copy->'media'->'refs') AS refs
                     WHERE refs.value->>'id' = $4)`,
      [message, accountId, deviceId, id],
    );
    if (!result.rowCount)
      throw new AccountError(404, 'Protected attachment is unavailable.');
  });
}

export function createProtectedMediaReader({
  contacts,
  store,
  objects,
}: {
  contacts: Contacts;
  store: Pick<AttachmentStore, 'readable'>;
  objects: Pick<ObjectStore, 'readAttachment'>;
}) {
  return async (session: AccountSession, data: Record<string, unknown>) => {
    const confirm = data['operation'] === 'protected-media-confirm';
    keys(data, [
      'operation',
      'directory',
      'message',
      'id',
      ...(confirm ? [] : ['index']),
    ]);
    const authority = { session, directory: fingerprint(data['directory']) };
    const part = {
      message: uuid(data['message']),
      id: uuid(data['id']),
      index: confirm
        ? 0
        : integer(data['index'], Math.ceil(chatFileLimit / partLimit) - 1),
    };
    const binding = { contacts, authority, ...part };
    await requireProtectedReference(binding);
    if (confirm) {
      await store.readable(authority, part);
      return { status: 'readable' };
    }
    const release = reserveOperationMemory(partLimit * 8);
    if (!release) throw new AccountError(429, 'Transfers busy. Resume later.');
    try {
      const result = await readAcceptedAttachmentPart({
        store,
        objects,
        authority,
        part,
      });
      await requireProtectedReference(binding);
      return result;
    } finally {
      release();
    }
  };
}
