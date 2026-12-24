import { AccountError, keys, object, uuid } from '../account/index.ts';
import { deviceLimit } from '../devices/index.ts';
import { groupArchiveGrant, groupArchiveRecipientId } from './group-archive.ts';
import type { GroupArchiveGrant } from './group-archive.ts';

const invalid = () =>
  new AccountError(400, 'Invalid protected view-once grants.');

export interface RecipientGrantBundle {
  accountId: string;
  grants: GroupArchiveGrant[];
}

export function recipientGrantBundle(raw: unknown): RecipientGrantBundle {
  const d = object(raw);
  keys(d, ['accountId', 'grants']);
  const accountId = uuid(d['accountId']);
  if (
    !Array.isArray(d['grants']) ||
    !d['grants'].length ||
    d['grants'].length > deviceLimit + 1
  )
    throw invalid();
  const grants = d['grants'].map(groupArchiveGrant);
  if (
    grants[0]!.deviceId !== null ||
    grants.some(
      (grant, index) =>
        grant.accountId !== accountId ||
        (index > 0 &&
          groupArchiveRecipientId(grant) <=
            groupArchiveRecipientId(grants[index - 1]!)),
    )
  )
    throw invalid();
  return { accountId, grants };
}
