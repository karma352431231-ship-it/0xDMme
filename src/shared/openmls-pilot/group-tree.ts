import { AccountError, keys, object } from '../account/index.ts';
import { attachmentRef, partLimit } from '../attachments/index.ts';
import type { AttachmentRef } from '../attachments/index.ts';
import { canonical, deviceLimit, fingerprint } from '../devices/index.ts';
import { groupParticipantLimit } from '../groups/index.ts';
import { integer } from '../vault/index.ts';

export const groupTreeBytes = 64 * 1024 * 1024;
export const groupTreeBlockLimit = groupParticipantLimit * deviceLimit * 2;

export interface GroupTreeBlockRef {
  hash: string;
  bytes: number;
}

export interface GroupTreeReference {
  layout: AttachmentRef;
  blocks: GroupTreeBlockRef[];
}

export interface GroupTreeScope {
  groupId: string;
  mlsId: string;
  head: string;
  cut: string;
  sequence: number;
  previous: string | null;
  publisher: string;
  device: string;
}

export function groupTreeContext(
  scope: GroupTreeScope,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical([
      '0xDMme group tree layout v1',
      scope.groupId,
      scope.mlsId,
      scope.head,
      scope.cut,
      scope.sequence,
      scope.previous,
      scope.publisher,
      scope.device,
    ]),
  );
}

export function groupTreeBlock(raw: unknown): GroupTreeBlockRef {
  const data = object(raw);
  keys(data, ['hash', 'bytes']);
  const bytes = integer(data['bytes'], partLimit);
  if (bytes <= 28) throw new AccountError(400, 'Invalid protected tree block.');
  return { hash: fingerprint(data['hash']), bytes };
}

export function groupTreeReference(raw: unknown): GroupTreeReference {
  const data = object(raw);
  keys(data, ['layout', 'blocks']);
  if (
    !Array.isArray(data['blocks']) ||
    !data['blocks'].length ||
    data['blocks'].length > groupTreeBlockLimit
  )
    throw new AccountError(400, 'Invalid protected tree block references.');
  const blocks = data['blocks'].map(groupTreeBlock);
  const total = blocks.reduce((sum, block) => sum + block.bytes - 28, 0);
  if (
    total > groupTreeBytes ||
    blocks.some(
      (block, index) => index > 0 && block.hash <= blocks[index - 1]!.hash,
    )
  )
    throw new AccountError(400, 'Invalid protected tree block references.');
  return {
    layout: attachmentRef(data['layout'], 3_000_000),
    blocks,
  };
}
