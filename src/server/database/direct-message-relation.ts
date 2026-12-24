import { AccountError } from '../../shared/account/index.ts';
import type { MessageRelation } from '../../shared/daily/index.ts';
import type { MessagePacket } from '../../shared/messages/index.ts';

interface RelationSource {
  sender: string;
  recipient: string;
  kind: MessagePacket['kind'];
  relation: MessageRelation;
}
export interface RelationTarget {
  sender: string;
  recipient: string;
  hash: string;
  kind: MessagePacket['kind'];
  relation: boolean;
  viewOnce: boolean;
}

export function assertDirectRelationTarget(
  source: RelationSource,
  target: RelationTarget | null,
) {
  if (!target) throw new AccountError(409, 'Original message unavailable.');
  const { relation } = source;
  const ids = [target.sender, target.recipient];
  if (
    target.relation ||
    target.hash !== relation.hash ||
    target.sender !== relation.author ||
    !ids.includes(source.sender) ||
    !ids.includes(source.recipient)
  )
    throw new AccountError(409, 'Original message does not match.');
  assertActionOwner(source, target);
}

function assertActionOwner(source: RelationSource, target: RelationTarget) {
  if (source.kind !== 'text' || target.kind === 'profile')
    throw new AccountError(403, 'Change not allowed.');
  if (
    source.relation.type === 'edit' &&
    (target.sender !== source.sender ||
      target.kind !== 'text' ||
      target.viewOnce)
  )
    throw new AccountError(403, 'Only the author can edit text.');
  if (source.relation.type === 'pin' && target.viewOnce)
    throw new AccountError(403, 'Change not allowed.');
}
