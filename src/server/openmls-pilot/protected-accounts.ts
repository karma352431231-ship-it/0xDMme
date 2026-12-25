import { AccountError } from '../../shared/account/index.ts';

/** The accounts whose messages are protected. The rule follows whoever writes:
 * these accounts send only the protected formats, and the others keep using the
 * earlier ones, also when they write to one of these accounts. */
export interface ProtectedAccounts {
  includes(accountId: string): boolean;
}

export const everyAccount: ProtectedAccounts = { includes: () => true };

export function admitProtectedAccount(
  accounts: ProtectedAccounts,
  accountId: string,
): void {
  if (!accounts.includes(accountId))
    throw new AccountError(
      403,
      'Message protection is not available for this account yet.',
    );
}

/** An account outside the rollout has no protected keys, so nothing is sent
 * instead of falling back to a format its sender did not choose. */
export function requireProtectedRecipients(
  accounts: ProtectedAccounts,
  recipients: Iterable<string>,
): void {
  for (const recipient of recipients)
    if (!accounts.includes(recipient))
      throw new AccountError(
        409,
        'Someone in this conversation cannot receive protected messages yet.',
      );
}
