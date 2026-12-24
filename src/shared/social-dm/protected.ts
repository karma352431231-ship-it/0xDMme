import { AccountError, keys, object } from '../account/index.ts';
import { integer } from '../vault/index.ts';
import { fingerprint } from '../devices/index.ts';
import { protectedPublication } from '../openmls-pilot/protected-delivery.ts';
import type { ProtectedPublication } from '../openmls-pilot/protected-delivery.ts';
import type { MessagePacket } from '../messages/index.ts';

/** Native social indexes retain their existing routing fields. The actual text
 * and all archive authority are in the authenticated PQ publication. */
export type ProtectedHandlePacket = Pick<
  MessagePacket,
  | 'id'
  | 'sender'
  | 'recipient'
  | 'deviceId'
  | 'senderDirectory'
  | 'recipientDirectory'
  | 'senderRevision'
  | 'recipientRevision'
  | 'relation'
  | 'viewOnce'
  | 'attachments'
  | 'socialMedia'
> & {
  version: 2;
  kind: 'text' | 'attachment';
  protected: ProtectedPublication;
  acceptedAt: number;
  liveHash?: string;
};

export function handlePacket(
  publication: ProtectedPublication,
  metadata: {
    senderRevision: number;
    recipientRevision: number;
    acceptedAt: number;
    liveHash?: string;
  },
): ProtectedHandlePacket {
  const { manifest } = publication;
  const { scope } = manifest;
  return {
    version: 2,
    kind: publication.media ? 'attachment' : 'text',
    id: scope.id,
    sender: scope.senderAccount,
    recipient: scope.recipientAccount,
    deviceId: scope.senderDevice,
    senderDirectory: manifest.senderDirectory,
    recipientDirectory: manifest.recipientDirectory,
    ...(manifest.relation ? { relation: manifest.relation } : {}),
    ...(manifest.viewOnceHash
      ? { viewOnce: { hash: manifest.viewOnceHash } }
      : {}),
    ...(publication.media ? { attachments: publication.media.refs } : {}),
    ...(manifest.socialMedia ? { socialMedia: manifest.socialMedia } : {}),
    ...metadata,
    protected: publication,
  };
}

export function protectedHandlePacket(input: unknown): ProtectedHandlePacket {
  const data = object(input);
  const publication = protectedPublication(data['protected']);
  const parsed = handlePacket(publication, {
    senderRevision: integer(data['senderRevision'], 128),
    recipientRevision: integer(data['recipientRevision'], 128),
    acceptedAt: integer(data['acceptedAt'], Number.MAX_SAFE_INTEGER),
    ...(Object.hasOwn(data, 'liveHash')
      ? { liveHash: fingerprint(data['liveHash']) }
      : {}),
  });
  keys(data, Object.keys(parsed));
  if (
    data['version'] !== 2 ||
    data['id'] !== parsed.id ||
    data['sender'] !== parsed.sender ||
    data['recipient'] !== parsed.recipient ||
    data['deviceId'] !== parsed.deviceId ||
    data['senderDirectory'] !== parsed.senderDirectory ||
    data['recipientDirectory'] !== parsed.recipientDirectory ||
    data['kind'] !== parsed.kind
  )
    throw new AccountError(400, 'Protected handle packet scope differs.');
  return parsed;
}
