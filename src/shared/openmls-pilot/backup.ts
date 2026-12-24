import { integer } from '../vault/index.ts';
import { optionalRelation } from '../daily/index.ts';
import { AccountError, keys, object, uuid } from '../account/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import type { GroupArchiveRecipient } from './group-archive.ts';
import { recipientGrantBundle } from './recipient-grants.ts';
import type { RecipientGrantBundle } from './recipient-grants.ts';

export const protectedBackupHeaderLimit = 160 * 1024;
export interface ProtectedBackupAuthority {
  directory: string;
  grants: RecipientGrantBundle;
}
export function protectedBackupAuthority(
  raw: unknown,
): ProtectedBackupAuthority {
  const data = object(raw);
  keys(data, ['directory', 'grants']);
  return {
    directory: fingerprint(data['directory']),
    grants: recipientGrantBundle(data['grants']),
  };
}
export function backupGrantContext(
  identity: { id: string; accountId: string; epoch: number; directory: string },
  recipient: GroupArchiveRecipient,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme protected backup grant v2', identity, recipient]),
  );
}
export function backupKeyContext(
  identity: { id: string; accountId: string; epoch: number },
  authority: ProtectedBackupAuthority,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme protected backup key v2', identity, authority]),
  );
}

export interface ProtectedBackupItem {
  id: string;
  hash: string;
  sender: string;
  peer: string;
  sequence: number;
  bytes: number;
  kind: 'text' | 'attachment' | 'profile';
  relation?: import('../daily/index.ts').MessageRelation;
}
export function protectedBackupItem(input: unknown): ProtectedBackupItem {
  const data = object(input);
  keys(data, [
    'id',
    'hash',
    'sender',
    'peer',
    'sequence',
    'bytes',
    'kind',
    ...(Object.hasOwn(data, 'relation') ? ['relation'] : []),
  ]);
  if (
    data['kind'] !== 'text' &&
    data['kind'] !== 'attachment' &&
    data['kind'] !== 'profile'
  )
    throw new AccountError(400, 'Invalid protected backup item.');
  return {
    id: uuid(data['id']),
    hash: fingerprint(data['hash']),
    sender: uuid(data['sender']),
    peer: uuid(data['peer']),
    sequence: integer(data['sequence'], Number.MAX_SAFE_INTEGER),
    bytes: integer(data['bytes'], Number.MAX_SAFE_INTEGER),
    kind: data['kind'],
    ...optionalRelation(data['relation']),
  };
}
