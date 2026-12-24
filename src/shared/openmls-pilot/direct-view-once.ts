import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { integer } from '../vault/index.ts';
import { viewOnceCipherBytes } from '../view-once/index.ts';
import type { ViewOnceHeader } from '../view-once/index.ts';
import type { GroupArchiveRecipient } from './group-archive.ts';
import { recipientGrantBundle } from './recipient-grants.ts';
import type { RecipientGrantBundle } from './recipient-grants.ts';

export interface ProtectedDirectOnceManifest extends Omit<
  ViewOnceHeader,
  'version' | 'scope' | 'key'
> {
  version: 2;
  scope: 'private' | 'public';
  senderDevice: string;
  senderDirectory: string;
  recipientDirectory: string;
  bundle: RecipientGrantBundle;
}

const invalid = () =>
  new AccountError(400, 'Invalid protected direct view-once delivery.');

export function protectedDirectOnceManifest(
  input: unknown,
): ProtectedDirectOnceManifest {
  const raw = object(input);
  keys(raw, [
    'version',
    'scope',
    'id',
    'sender',
    'recipient',
    'senderDevice',
    'senderDirectory',
    'recipientDirectory',
    'policy',
    'bytes',
    'hash',
    'iv',
    'bundle',
  ]);
  const bytes = integer(raw['bytes'], viewOnceCipherBytes);
  if (
    raw['version'] !== 2 ||
    (raw['scope'] !== 'private' && raw['scope'] !== 'public') ||
    (raw['policy'] !== 'file' && raw['policy'] !== 'mobile') ||
    bytes < 16 ||
    base64(raw['iv'], 12).length !== 12
  )
    throw invalid();
  const sender = uuid(raw['sender']);
  const recipient = uuid(raw['recipient']);
  const bundle = recipientGrantBundle(raw['bundle']);
  if (sender === recipient || bundle.accountId !== recipient) throw invalid();
  return {
    version: 2,
    scope: raw['scope'],
    id: uuid(raw['id']),
    sender,
    recipient,
    senderDevice: uuid(raw['senderDevice']),
    senderDirectory: fingerprint(raw['senderDirectory']),
    recipientDirectory: fingerprint(raw['recipientDirectory']),
    policy: raw['policy'],
    bytes,
    hash: fingerprint(raw['hash']),
    iv: raw['iv'] as string,
    bundle,
  };
}

export function protectedDirectOnceHash(
  manifest: ProtectedDirectOnceManifest,
): Promise<string> {
  return digest(canonical(['0xDMme protected direct view-once v2', manifest]));
}

type GrantScope = Pick<
  ProtectedDirectOnceManifest,
  | 'scope'
  | 'id'
  | 'recipient'
  | 'sender'
  | 'senderDevice'
  | 'senderDirectory'
  | 'recipientDirectory'
>;
export function directOnceGrantContext(
  scope: GrantScope,
  recipient: GroupArchiveRecipient,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical([
      scope.scope === 'public'
        ? '0xDMme protected handle view-once grant v2'
        : '0xDMme protected direct view-once grant v2',
      scope.id,
      scope.recipient,
      scope.sender,
      scope.senderDevice,
      scope.senderDirectory,
      scope.recipientDirectory,
      { accountId: recipient.accountId, deviceId: recipient.deviceId },
    ]),
  );
}
