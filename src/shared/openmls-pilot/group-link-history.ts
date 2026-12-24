import { keys, object, uuid } from '../account/index.ts';
import { canonical } from '../devices/index.ts';
import { linkHistoryGrant } from './link-history.ts';
import type { LinkHistoryGrant } from './link-history.ts';
export type GroupLinkGrant = LinkHistoryGrant & { groupId: string };
export function groupLinkGrant(input: unknown): GroupLinkGrant {
  const data = object(input);
  keys(data, ['groupId', 'body', 'envelope', 'signature']);
  const { groupId, ...grant } = data;
  return { ...linkHistoryGrant(grant), groupId: uuid(groupId) };
}
export function groupLinkStatement(
  groupId: string,
  body: LinkHistoryGrant['body'],
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    canonical(['0xDMme linked group history grant v1', groupId, body]),
  );
}
