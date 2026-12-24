import { AccountError, keys, object, uuid } from '../account/index.ts';
import {
  attachmentRef,
  attachmentRefs,
  chatFileLimit,
} from '../attachments/index.ts';
import type { AttachmentRef } from '../attachments/index.ts';
import { canonical, fingerprint } from '../devices/index.ts';
import {
  groupMessageRelation,
  groupTextBytes,
} from '../group-messages/index.ts';
import type { GroupPacket } from '../group-messages/index.ts';
import { viewOnceReference } from '../view-once/index.ts';
import { encodedBytes, pilotSignatureBytes } from './index.ts';
import type { GroupArchiveScope } from './group-archive.ts';

export const groupArchiveMessageBytes = groupTextBytes + 28;
export const groupApplicationMessageBytes = groupArchiveMessageBytes + 256;

export interface GroupHistoryMessageScope {
  groupId: string;
  archiveId: string;
  id: string;
  sender: string;
  device: string;
}

interface GroupHistoryCopyCore {
  scope: GroupHistoryMessageScope;
  ciphertext: AttachmentRef;
}

export interface GroupHistoryLive {
  stage: string;
  mlsId: string;
  packet: string;
}
export type GroupHistoryHeader = Pick<
  GroupPacket,
  'kind' | 'relation' | 'attachments' | 'viewOnce'
>;

type ArchiveOnlyCopy =
  { version: 1 } | { version: 3; header: GroupHistoryHeader };
type LiveCopy = { live: GroupHistoryLive; wrappedKey: string } & (
  { version: 2 } | { version: 4; header: GroupHistoryHeader }
);

export type GroupHistoryCopyManifest = GroupHistoryCopyCore &
  (ArchiveOnlyCopy | LiveCopy);

export function groupHistoryHasLive(
  manifest: GroupHistoryCopyManifest,
): manifest is GroupHistoryCopyCore & LiveCopy {
  return manifest.version === 2 || manifest.version === 4;
}

export function groupHistoryHeader(
  manifest: GroupHistoryCopyManifest,
): GroupHistoryHeader | undefined {
  return manifest.version === 3 || manifest.version === 4
    ? manifest.header
    : undefined;
}

export function groupHistoryMessageHeader(value: unknown): GroupHistoryHeader {
  const data = object(value);
  const kind = data['kind'];
  if (kind !== 'text' && kind !== 'attachment' && kind !== 'profile')
    throw new AccountError(400, 'Invalid protected group message kind.');
  keys(data, ['kind', ...headerFields(data, kind)]);
  return {
    kind,
    ...headerActions(data, kind),
    ...(kind === 'attachment'
      ? { attachments: attachmentRefs(data['attachments'], chatFileLimit) }
      : {}),
  };
}

function headerFields(
  data: Record<string, unknown>,
  kind: GroupPacket['kind'],
): string[] {
  return [
    ...(data['relation'] === undefined ? [] : ['relation']),
    ...(data['viewOnce'] === undefined ? [] : ['viewOnce']),
    ...(kind === 'attachment' ? ['attachments'] : []),
  ];
}

function headerActions(
  data: Record<string, unknown>,
  kind: GroupPacket['kind'],
): Pick<GroupHistoryHeader, 'relation' | 'viewOnce'> {
  const relation = data['relation'] !== undefined;
  const once = data['viewOnce'] !== undefined;
  if ((relation || once) && (kind !== 'text' || (relation && once)))
    throw new AccountError(400, 'Invalid protected group message action.');
  return {
    ...(relation ? { relation: groupMessageRelation(data['relation']) } : {}),
    ...(once ? { viewOnce: viewOnceReference(data['viewOnce']) } : {}),
  };
}

export interface GroupHistoryCopyProof {
  manifest: GroupHistoryCopyManifest;
  signature: string;
}

export function groupHistoryMessageScope(
  value: unknown,
): GroupHistoryMessageScope {
  const data = object(value);
  keys(data, ['groupId', 'archiveId', 'id', 'sender', 'device']);
  return {
    groupId: uuid(data['groupId']),
    archiveId: uuid(data['archiveId']),
    id: uuid(data['id']),
    sender: uuid(data['sender']),
    device: uuid(data['device']),
  };
}

function copyVersion(value: unknown): 1 | 2 | 3 | 4 {
  if (value !== 1 && value !== 2 && value !== 3 && value !== 4)
    throw new AccountError(400, 'Unknown protected group history format.');
  return value;
}

function copyFields(
  data: Record<string, unknown>,
  version: 1 | 2 | 3 | 4,
): GroupHistoryCopyManifest {
  const application = version >= 3;
  const live = version === 2 || version === 4;
  keys(data, [
    'version',
    'scope',
    'ciphertext',
    ...(live ? ['live', 'wrappedKey'] : []),
    ...(application ? ['header'] : []),
  ]);
  const core = {
    scope: groupHistoryMessageScope(data['scope']),
    ciphertext: attachmentRef(
      data['ciphertext'],
      application ? groupApplicationMessageBytes : groupArchiveMessageBytes,
    ),
  };
  if (version === 1) return { version, ...core };
  if (version === 3)
    return {
      version,
      ...core,
      header: groupHistoryMessageHeader(data['header']),
    };
  const packet = {
    live: groupHistoryLive(data['live']),
    wrappedKey: encodedBytes(data['wrappedKey'], 60, true),
  };
  return version === 2
    ? { version, ...core, ...packet }
    : {
        version,
        ...core,
        ...packet,
        header: groupHistoryMessageHeader(data['header']),
      };
}

export function groupHistoryCopyProof(value: unknown): GroupHistoryCopyProof {
  const data = object(value);
  keys(data, ['manifest', 'signature']);
  const manifest = object(data['manifest']);
  return {
    manifest: copyFields(manifest, copyVersion(manifest['version'])),
    signature: encodedBytes(data['signature'], pilotSignatureBytes, true),
  };
}

function groupHistoryLive(raw: unknown): GroupHistoryLive {
  const data = object(raw);
  keys(data, ['stage', 'mlsId', 'packet']);
  return {
    stage: fingerprint(data['stage']),
    mlsId: encodedBytes(data['mlsId'], 16, true),
    packet: encodedBytes(data['packet'], 48 * 1024),
  };
}

const encoder = new TextEncoder();

export function groupHistoryCopyStatement(
  manifest: GroupHistoryCopyManifest,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical([
      `0xDMme group history copy proof v${manifest.version}`,
      manifest,
    ]),
  );
}

/** The MLS-protected key and the archived key open the same independently
 * sealed message bytes. The ciphertext identity is included in the MLS packet. */
export function groupHistoryLiveStatement(
  core: GroupHistoryCopyCore,
  key: string,
  headerHash?: string,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical({
      scope: core.scope,
      ciphertext: core.ciphertext,
      key,
      ...(headerHash ? { headerHash } : {}),
    }),
  );
}

export function groupHistoryCopyContext(
  epoch: GroupArchiveScope,
  scope: GroupHistoryMessageScope,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical(['0xDMme group history copy v1', epoch, scope]),
  );
}

export function groupHistoryKeyContext(
  epoch: GroupArchiveScope,
  scope: GroupHistoryMessageScope,
): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    canonical(['0xDMme group history content key v1', epoch, scope]),
  );
}
