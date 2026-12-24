import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import { canonical, digest, fingerprint } from '../devices/index.ts';
import { groupParticipantLimit } from '../groups/index.ts';
import { integer } from '../vault/index.ts';
import { viewOnceCipherBytes } from '../view-once/index.ts';
import type { ViewOnceHeader } from '../view-once/index.ts';
import type { GroupArchiveRecipient } from './group-archive.ts';
import { recipientGrantBundle } from './recipient-grants.ts';
import type { RecipientGrantBundle } from './recipient-grants.ts';

export const groupOnceGrantBytes = 128 * 1024;
export type GroupOnceIdentity = Omit<
  ViewOnceHeader,
  'version' | 'key' | 'scope'
> & { scope: 'group' };
export interface ProtectedGroupOnceManifest extends GroupOnceIdentity {
  version: 2;
  epoch: number;
  head: string;
  cut: string;
  senderDevice: string;
  media: boolean;
  recipients: { accountId: string; bytes: number; hash: string }[];
}
const encoder = new TextEncoder();
const invalid = () =>
  new AccountError(400, 'Invalid protected group view-once delivery.');

function recipientRefs(raw: unknown, sender: string) {
  if (!Array.isArray(raw) || raw.length >= groupParticipantLimit)
    throw invalid();
  const recipients = raw.map((value: unknown) => {
    const ref = object(value);
    keys(ref, ['accountId', 'bytes', 'hash']);
    const bytes = integer(ref['bytes'], groupOnceGrantBytes);
    if (!bytes) throw invalid();
    return {
      accountId: uuid(ref['accountId']),
      bytes,
      hash: fingerprint(ref['hash']),
    };
  });
  if (
    recipients.some(
      ({ accountId }, index) =>
        accountId === sender ||
        (index > 0 && accountId <= recipients[index - 1]!.accountId),
    )
  )
    throw invalid();
  return recipients;
}

export function protectedGroupOnceManifest(
  raw: unknown,
): ProtectedGroupOnceManifest {
  const d = object(raw);
  keys(d, [
    'version',
    'scope',
    'id',
    'sender',
    'recipient',
    'epoch',
    'head',
    'cut',
    'senderDevice',
    'media',
    'policy',
    'bytes',
    'hash',
    'iv',
    'recipients',
  ]);
  const bytes = integer(d['bytes'], viewOnceCipherBytes);
  const epoch = integer(d['epoch'], 100000);
  if (
    d['version'] !== 2 ||
    d['scope'] !== 'group' ||
    typeof d['media'] !== 'boolean' ||
    (d['policy'] !== 'mobile' && d['policy'] !== 'file') ||
    base64(d['iv'], 12).length !== 12 ||
    bytes < 16 ||
    !epoch
  )
    throw invalid();
  const sender = uuid(d['sender']);
  return {
    version: 2,
    scope: 'group',
    id: uuid(d['id']),
    sender,
    recipient: uuid(d['recipient']),
    epoch,
    head: fingerprint(d['head']),
    cut: fingerprint(d['cut']),
    senderDevice: uuid(d['senderDevice']),
    media: d['media'],
    policy: d['policy'],
    bytes,
    hash: fingerprint(d['hash']),
    iv: d['iv'] as string,
    recipients: recipientRefs(d['recipients'], sender),
  };
}

export function protectedGroupOnceHash(
  manifest: ProtectedGroupOnceManifest,
): Promise<string> {
  return digest(canonical(['0xDMme protected group view-once v2', manifest]));
}

export function groupOnceBundleBytes(bundle: RecipientGrantBundle): number {
  return encoder.encode(canonical(bundle)).length;
}

export async function verifyGroupOnceBundle(
  manifest: ProtectedGroupOnceManifest,
  raw: unknown,
): Promise<RecipientGrantBundle> {
  const bundle = recipientGrantBundle(raw);
  const ref = manifest.recipients.find(
    ({ accountId }) => accountId === bundle.accountId,
  );
  if (
    !ref ||
    ref.bytes !== groupOnceBundleBytes(bundle) ||
    ref.hash !== (await digest(canonical(bundle)))
  )
    throw invalid();
  return bundle;
}

type GrantScope = Pick<
  ProtectedGroupOnceManifest,
  'id' | 'recipient' | 'sender' | 'senderDevice' | 'epoch' | 'head' | 'cut'
>;
export function groupOnceGrantContext(
  scope: GrantScope,
  recipient: GroupArchiveRecipient,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical([
      '0xDMme protected group view-once grant v2',
      scope.id,
      scope.recipient,
      scope.sender,
      scope.senderDevice,
      scope.epoch,
      scope.head,
      scope.cut,
      { accountId: recipient.accountId, deviceId: recipient.deviceId },
    ]),
  );
}
