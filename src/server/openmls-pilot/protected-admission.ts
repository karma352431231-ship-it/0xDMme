import type { PoolClient } from 'pg';
import { AccountError } from '../../shared/account/index.ts';
import type {
  GroupMessageStore,
  GroupStore,
  MessageStore,
} from '../database/index.ts';
import { accountsWithRecovery } from './archive-material.ts';
import { requireProtectedRecipients } from './protected-accounts.ts';
import type { ProtectedAccounts } from './protected-accounts.ts';

/** An account without a code has no key to receive anything, so it stays out
 * of the group instead of holding back everyone in it. */
async function requireRecovery(
  client: PoolClient,
  actor: string,
  accounts: readonly string[],
): Promise<void> {
  const ready = await accountsWithRecovery(client, accounts);
  if (accounts.every((account) => ready.has(account))) return;
  throw new AccountError(
    409,
    accounts.includes(actor) && !ready.has(actor)
      ? 'Save your recovery code before messaging.'
      : 'This person still needs to save their recovery code.',
  );
}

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
  const required = (message: string) => (sender: string) =>
    accounts.includes(sender)
      ? Promise.reject(new AccountError(409, message))
      : Promise.resolve();
  stores.messages.setProtectedAdmission(
    required('Protected private messaging is required.'),
  );
  stores.groupMessages?.setProtectedAdmission(
    required('Protected group messaging is required.'),
  );
  stores.groups?.setMemberAdmission(async (client, actor, entering) => {
    if (!accounts.includes(actor)) return;
    requireProtectedRecipients(accounts, entering);
    await requireRecovery(client, actor, entering);
  });
}
