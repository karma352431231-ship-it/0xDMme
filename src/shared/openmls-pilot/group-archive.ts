import { AccountError, keys, object, uuid } from '../account/index.ts';
import {
  canonical,
  deviceLimit,
  digest,
  fingerprint,
} from '../devices/index.ts';
import { groupParticipantLimit } from '../groups/index.ts';
import { integer } from '../vault/index.ts';
import { encodedBytes, pilotSignatureBytes } from './index.ts';

export const groupArchivePageSize = 128;
export const groupArchiveMaterialPageSize = 3;
export const groupArchivePageByteLimit = 512 * 1024;
export const groupArchiveGrantLimit = groupParticipantLimit * (deviceLimit + 1);
export const groupArchivePageLimit = Math.ceil(
  groupArchiveGrantLimit / groupArchivePageSize,
);

export interface GroupArchiveScope {
  groupId: string;
  id: string;
  head: string;
  cut: string;
  epoch: number;
  publisher: string;
  device: string;
}

export interface GroupArchiveRecipient {
  accountId: string;
  deviceId: string | null;
}

export interface GroupArchiveGrant extends GroupArchiveRecipient {
  keyHash: string;
  envelope: string;
}

export interface GroupArchivePage {
  position: number;
  grants: GroupArchiveGrant[];
}

export interface GroupArchiveManifest {
  version: 1;
  scope: GroupArchiveScope;
  pages: { hash: string; count: number; bytes: number }[];
}

export interface GroupArchiveProof {
  manifest: GroupArchiveManifest;
  signature: string;
}

const encoder = new TextEncoder();
const invalid = () => new AccountError(400, 'Invalid protected group archive.');

export function groupArchiveScope(input: unknown): GroupArchiveScope {
  const data = object(input);
  keys(data, ['groupId', 'id', 'head', 'cut', 'epoch', 'publisher', 'device']);
  const epoch = integer(data['epoch'], 2_147_483_646);
  if (!epoch) throw invalid();
  return {
    groupId: uuid(data['groupId']),
    id: uuid(data['id']),
    head: fingerprint(data['head']),
    cut: fingerprint(data['cut']),
    epoch,
    publisher: uuid(data['publisher']),
    device: uuid(data['device']),
  };
}

export function groupArchiveRecipientId(
  recipient: GroupArchiveRecipient,
): string {
  return `${recipient.accountId}/${recipient.deviceId ?? ''}`;
}

export function groupArchiveGrant(raw: unknown): GroupArchiveGrant {
  const data = object(raw);
  keys(data, ['accountId', 'deviceId', 'keyHash', 'envelope']);
  return {
    accountId: uuid(data['accountId']),
    deviceId: data['deviceId'] === null ? null : uuid(data['deviceId']),
    keyHash: fingerprint(data['keyHash']),
    envelope: encodedBytes(data['envelope'], 2048),
  };
}

export function groupArchivePage(raw: unknown): GroupArchivePage {
  const data = object(raw);
  keys(data, ['position', 'grants']);
  const position = integer(data['position'], groupArchivePageLimit - 1);
  if (
    !Array.isArray(data['grants']) ||
    !data['grants'].length ||
    data['grants'].length > groupArchivePageSize
  )
    throw invalid();
  const grants = data['grants'].map(groupArchiveGrant);
  if (
    grants.some(
      (grant, index) =>
        index > 0 &&
        groupArchiveRecipientId(grant) <=
          groupArchiveRecipientId(grants[index - 1]!),
    )
  )
    throw invalid();
  return { position, grants };
}

function groupArchivePageRef(raw: unknown) {
  const data = object(raw);
  keys(data, ['hash', 'count', 'bytes']);
  const count = integer(data['count'], groupArchivePageSize);
  const bytes = integer(data['bytes'], groupArchivePageByteLimit);
  if (!count || !bytes) throw invalid();
  return { hash: fingerprint(data['hash']), count, bytes };
}

export function groupArchiveManifest(raw: unknown): GroupArchiveManifest {
  const data = object(raw);
  keys(data, ['version', 'scope', 'pages']);
  if (
    data['version'] !== 1 ||
    !Array.isArray(data['pages']) ||
    !data['pages'].length ||
    data['pages'].length > groupArchivePageLimit
  )
    throw invalid();
  const pages = data['pages'].map(groupArchivePageRef);
  if (
    pages.slice(0, -1).some(({ count }) => count !== groupArchivePageSize) ||
    pages.reduce((total, { count }) => total + count, 0) >
      groupArchiveGrantLimit
  )
    throw invalid();
  return { version: 1, scope: groupArchiveScope(data['scope']), pages };
}

export function groupArchiveProof(raw: unknown): GroupArchiveProof {
  const data = object(raw);
  keys(data, ['manifest', 'signature']);
  return {
    manifest: groupArchiveManifest(data['manifest']),
    signature: encodedBytes(data['signature'], pilotSignatureBytes, true),
  };
}

export function groupArchivePageHash(
  scope: GroupArchiveScope,
  page: GroupArchivePage,
): Promise<string> {
  return digest(canonical(['0xDMme group archive grants v1', scope, page]));
}

export function groupArchivePageBytes(page: GroupArchivePage): number {
  return encoder.encode(JSON.stringify(page)).length;
}

export function groupArchiveStatement(manifest: GroupArchiveManifest): Bytes {
  return encoder.encode(canonical(['0xDMme group archive epoch v1', manifest]));
}

type Bytes = Uint8Array<ArrayBuffer>;

export function groupArchiveGrantContext(
  scope: GroupArchiveScope,
  recipient: GroupArchiveRecipient,
): Bytes {
  return encoder.encode(
    canonical([
      '0xDMme group archive key v1',
      scope,
      recipient.accountId,
      recipient.deviceId,
    ]),
  );
}
