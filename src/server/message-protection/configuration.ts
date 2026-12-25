import { uuid } from '../../shared/account/index.ts';
import { everyAccount } from '../openmls-pilot/index.ts';
import type { ProtectedAccounts } from '../openmls-pilot/index.ts';

const maximumAccounts = 64;

function listedAccounts(value: string | undefined): ProtectedAccounts {
  const listed = (value ?? '').split(',').map((id) => id.trim());
  if (!value || listed.length > maximumAccounts)
    throw new Error('Message protection requires a bounded account list.');
  const accounts = new Set(listed.map(uuid));
  if (accounts.size !== listed.length)
    throw new Error('Message protection accounts are repeated.');
  return { includes: (id) => accounts.has(id) };
}

/** Message protection is off unless the server is configured for a list of
 * accounts or for everyone. Anything else stops the startup, so a mistyped
 * setting never widens or drops the protection. */
export function readMessageProtection(
  environment: Readonly<Record<string, string | undefined>>,
): ProtectedAccounts | null {
  const mode = environment['HASH_TALK_MESSAGE_PROTECTION'];
  const accounts = environment['HASH_TALK_MESSAGE_PROTECTION_ACCOUNTS'];
  if (mode === 'accounts') return listedAccounts(accounts);
  if (accounts !== undefined)
    throw new Error('A protected account list requires its own mode.');
  if (mode === 'everyone') return everyAccount;
  if (mode === undefined || mode === 'off') return null;
  throw new Error('Invalid message protection mode.');
}
