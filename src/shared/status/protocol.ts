import type { GroupArchiveRecipient } from '../openmls-pilot/group-archive.ts';
import { encodedBytes, pilotSignatureBytes } from '../openmls-pilot/index.ts';
import { recipientGrantBundle } from '../openmls-pilot/recipient-grants.ts';
import type { RecipientGrantBundle } from '../openmls-pilot/recipient-grants.ts';
import { AccountError, base64, keys, object, uuid } from '../account/index.ts';
import {
  canonical,
  digest,
  eventHash,
  fingerprint,
  verify,
} from '../devices/index.ts';
import type { DirectoryEvent } from '../devices/index.ts';
import { attachmentRefs } from '../attachments/index.ts';
import type { AttachmentRef } from '../attachments/index.ts';
import { integer } from '../vault/index.ts';
import type { RoomKeyArchive } from '../messages/index.ts';
import {
  roomKeyArchive,
  megolmContent,
  matrixBase64,
} from '../messages/index.ts';
interface StatusPacketBody {
  id: string;
  author: string;
  deviceId: string;
  directory: string;
  authorityRevision: number;
  kind: 'text' | 'photo';
  publishedAt: number;
  audienceHead: string;
  content: Record<string, unknown>;
  attachments?: AttachmentRef[];
  signature: string;
}
export interface ClassicalStatusPacket extends StatusPacketBody {
  version: 1;
  senderKey: string;
  signingKey: string;
}
export interface ProtectedStatusPacket extends StatusPacketBody {
  version: 2;
  pqSignature: string;
}
export type StatusPacket = ClassicalStatusPacket | ProtectedStatusPacket;
interface StatusRecipientBody {
  accountId: string;
  directory: string;
  authorityRevision: number;
}
export interface StatusRecipient extends StatusRecipientBody {
  archive: RoomKeyArchive;
}
export interface ProtectedStatusRecipient extends StatusRecipientBody {
  grants: RecipientGrantBundle;
}
interface StatusEnvelopeBody {
  id: string;
  author: string;
  deviceId: string;
  directory: string;
  authorityRevision: number;
  contentHash: string;
  signature: string;
}
export interface ClassicalStatusEnvelope extends StatusEnvelopeBody {
  version: 1;
  recipient: StatusRecipient;
}
export interface ProtectedStatusEnvelope extends StatusEnvelopeBody {
  version: 2;
  recipient: ProtectedStatusRecipient;
  pqSignature: string;
}
export type StatusEnvelope = ClassicalStatusEnvelope | ProtectedStatusEnvelope;
function positive(input: unknown, max = Number.MAX_SAFE_INTEGER): number {
  const result = integer(input, max);
  if (!result) throw new AccountError(400, 'Invalid status revision.');
  return result;
}
function bytes(input: unknown, size: number): string {
  if (base64(input, size).length !== size)
    throw new AccountError(400, 'Invalid status key or signature.');
  return input as string;
}
function packetBody(d: Record<string, unknown>): StatusPacketBody {
  if (d['kind'] !== 'text' && d['kind'] !== 'photo')
    throw new AccountError(400, 'Invalid status.');
  return {
    id: uuid(d['id']),
    author: uuid(d['author']),
    deviceId: uuid(d['deviceId']),
    directory: fingerprint(d['directory']),
    authorityRevision: positive(d['authorityRevision'], 128),
    kind: d['kind'],
    publishedAt: integer(d['publishedAt'], Number.MAX_SAFE_INTEGER),
    audienceHead: fingerprint(d['audienceHead']),
    content: object(d['content']),
    ...(d['kind'] === 'photo'
      ? { attachments: attachmentRefs(d['attachments']) }
      : {}),
    signature: bytes(d['signature'], 64),
  };
}
function protectedContent(input: unknown) {
  const data = object(input);
  keys(data, ['iv', 'ciphertext']);
  if (
    base64(data['iv'], 12).length !== 12 ||
    base64(data['ciphertext'], 3000016).length < 16
  )
    throw new AccountError(400, 'Invalid protected status content.');
  return { iv: data['iv'] as string, ciphertext: data['ciphertext'] as string };
}
export function statusPacket(input: unknown): StatusPacket {
  const d = object(input);
  const fields = [
    'version',
    'id',
    'author',
    'deviceId',
    'directory',
    'authorityRevision',
    'kind',
    'publishedAt',
    'audienceHead',
    'content',
    'signature',
    ...(d['kind'] === 'photo' ? ['attachments'] : []),
  ];
  if (d['version'] === 2) {
    keys(d, [...fields, 'pqSignature']);
    return {
      ...packetBody(d),
      version: 2,
      content: protectedContent(d['content']),
      pqSignature: encodedBytes(d['pqSignature'], pilotSignatureBytes, true),
    };
  }
  if (d['version'] !== 1) throw new AccountError(400, 'Invalid status.');
  keys(d, [...fields, 'senderKey', 'signingKey']);
  const content = megolmContent(d['content']);
  if (
    content['sender_key'] !== matrixBase64(d['senderKey'], 32) ||
    content['device_id'] !== d['deviceId']
  )
    throw new AccountError(400, 'Status origin does not match.');
  return {
    ...packetBody(d),
    version: 1,
    senderKey: matrixBase64(d['senderKey'], 32),
    signingKey: matrixBase64(d['signingKey'], 32),
    content,
  };
}
function envelopeBody(d: Record<string, unknown>): StatusEnvelopeBody {
  return {
    id: uuid(d['id']),
    author: uuid(d['author']),
    deviceId: uuid(d['deviceId']),
    directory: fingerprint(d['directory']),
    authorityRevision: positive(d['authorityRevision'], 128),
    contentHash: fingerprint(d['contentHash']),
    signature: bytes(d['signature'], 64),
  };
}
function recipientBody(r: Record<string, unknown>): StatusRecipientBody {
  return {
    accountId: uuid(r['accountId']),
    directory: fingerprint(r['directory']),
    authorityRevision: positive(r['authorityRevision'], 128),
  };
}
export function statusEnvelope(input: unknown): StatusEnvelope {
  const d = object(input);
  const fields = [
    'version',
    'id',
    'author',
    'deviceId',
    'directory',
    'authorityRevision',
    'contentHash',
    'recipient',
    'signature',
  ];
  const raw = object(d['recipient']);
  const r = recipientBody(raw);
  if (d['version'] === 2) {
    keys(d, [...fields, 'pqSignature']);
    keys(raw, ['accountId', 'directory', 'authorityRevision', 'grants']);
    const grants = recipientGrantBundle(raw['grants']);
    if (grants.accountId !== r.accountId)
      throw new AccountError(400, 'Status recipient does not match.');
    return {
      ...envelopeBody(d),
      version: 2,
      recipient: { ...r, grants },
      pqSignature: encodedBytes(d['pqSignature'], pilotSignatureBytes, true),
    };
  }
  if (d['version'] !== 1)
    throw new AccountError(400, 'Invalid status recipient.');
  keys(d, fields);
  keys(raw, ['accountId', 'directory', 'authorityRevision', 'archive']);
  const archive = roomKeyArchive(raw['archive']);
  if (archive.accountId !== r.accountId)
    throw new AccountError(400, 'Status recipient does not match.');
  return { ...envelopeBody(d), version: 1, recipient: { ...r, archive } };
}
export function statusEnvelopes(input: unknown): StatusEnvelope[] {
  if (!Array.isArray(input) || !input.length || input.length > 16)
    throw new AccountError(400, 'Invalid recipient page.');
  const result = input.map(statusEnvelope);
  if (new Set(result.map((r) => r.recipient.accountId)).size !== result.length)
    throw new AccountError(400, 'Duplicate recipient.');
  return result;
}
function proof(domain: string, input: StatusPacket | StatusEnvelope): string {
  const { signature: ignored, ...body } = input;
  void ignored;
  return canonical([domain, input.version, body]);
}
export function statusPacketProof(packet: StatusPacket): string {
  return proof('0xdmme-status', packet);
}
export function statusEnvelopeProof(envelope: StatusEnvelope): string {
  return proof('0xdmme-status-recipient', envelope);
}
export async function statusEnvelopeHash(
  envelope: StatusEnvelope,
): Promise<string> {
  return digest(canonical(statusEnvelope(envelope)));
}
/** Publication transcript is private to the author; readers receive only their own signed capsule. */
export async function statusAudienceHead(
  previous: string | null,
  envelopes: StatusEnvelope[],
): Promise<string> {
  return digest(
    canonical([previous, await Promise.all(envelopes.map(statusEnvelopeHash))]),
  );
}
async function signing(
  input: StatusPacket | StatusEnvelope,
  event: DirectoryEvent,
): Promise<string> {
  const signer = event.devices.find((d) => d.id === input.deviceId);
  if (
    !signer ||
    event.accountId !== input.author ||
    event.revision !== input.authorityRevision ||
    (await eventHash(event)) !== input.directory
  )
    throw new AccountError(403, 'Status lacks source authority.');
  return signer.signing;
}
export async function verifyStatusPacket(
  input: unknown,
  event: DirectoryEvent,
): Promise<StatusPacket> {
  const packet = statusPacket(input);
  await verify(
    await signing(packet, event),
    packet.signature,
    statusPacketProof(packet),
  );
  return packet;
}
export async function verifyStatusEnvelope(
  input: unknown,
  event: DirectoryEvent,
): Promise<StatusEnvelope> {
  const envelope = statusEnvelope(input);
  await verify(
    await signing(envelope, event),
    envelope.signature,
    statusEnvelopeProof(envelope),
  );
  return envelope;
}
export function statusRoom(id: string): string {
  return `!status_${uuid(id)}:0xdmme.app`;
}

export function protectedStatusStatement(
  input: ProtectedStatusPacket | ProtectedStatusEnvelope,
): Uint8Array<ArrayBuffer> {
  const { signature, pqSignature, ...body } = input;
  void signature;
  void pqSignature;
  return new TextEncoder().encode(
    canonical(['0xDMme protected status v2', body]),
  );
}

export function protectedStatusGrantContext(
  envelope: Pick<
    ProtectedStatusEnvelope,
    'id' | 'author' | 'deviceId' | 'directory' | 'contentHash'
  >,
  recipient: { accountId: string; directory: string },
  device: GroupArchiveRecipient,
) {
  return new TextEncoder().encode(
    canonical([
      '0xDMme protected status grant v2',
      envelope.id,
      envelope.author,
      envelope.deviceId,
      envelope.directory,
      envelope.contentHash,
      recipient.accountId,
      recipient.directory,
      { accountId: device.accountId, deviceId: device.deviceId },
    ]),
  );
}
