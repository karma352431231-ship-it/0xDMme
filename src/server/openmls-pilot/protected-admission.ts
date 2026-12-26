import { AccountError } from '../../shared/account/index.ts';
import type {
  GroupMessageStore,
  GroupStore,
  MessageStore,
} from '../database/index.ts';
import { requireRecoveryCodes } from './archive-material.ts';
import { newVersionRequired } from '../../shared/openmls-pilot/index.ts';
import { requireProtectedRecipients } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';

/** New private and group content from a protected account uses only the
 * protected formats, and only accounts with a recovery code enter a group
 * through it. Accepted content is unchanged. */
export function requireProtectedAdmission(
  accounts: ProtectedAccounts,
  stores: {
    messages: Pick<MessageStore, 'setProtectedAdmission'>;
    groupMessages?:
      Pick<GroupMessageStore, 'setProtectedAdmission'> | undefined;
    groups?: Pick<GroupStore, 'setMemberAdmission'> | undefined;
  },
): void {
  const required = (sender: string) =>
    accounts.includes(sender)
      ? Promise.reject(new AccountError(409, newVersionRequired))
      : Promise.resolve();
  stores.messages.setProtectedAdmission(required);
  stores.groupMessages?.setProtectedAdmission(required);
  stores.groups?.setMemberAdmission(async (client, actor, entering) => {
    if (!accounts.includes(actor)) return;
    requireProtectedRecipients(accounts, entering);
    // An account without a code has no key to receive anything, so it stays out
    // of the group instead of holding back everyone in it.
    await requireRecoveryCodes(client, actor, entering);
  });
}
