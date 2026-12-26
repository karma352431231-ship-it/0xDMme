import { AccountError, keys, uuid } from '../../shared/account/index.ts';
import { dmSettings } from '../../shared/dm-settings/index.ts';
import type {
  ContactAuthority,
  PublicProfileStore,
} from '../database/index.ts';

/** Signed commands for who may start a handle conversation (26/12/2026). */
export const dmOperations = [
  'dm-settings-state',
  'dm-settings',
  'dm-reach',
] as const;

/** Validate a signed DM setting command before calling its store. */
export function dmOperation(
  store: PublicProfileStore['dmSettings'],
  input: {
    operation: string;
    authority: ContactAuthority;
    data: Record<string, unknown>;
  },
) {
  const { operation, authority, data } = input;
  if (operation === 'dm-settings-state') {
    keys(data, []);
    return store.state(authority);
  }
  if (operation === 'dm-settings')
    return store.replace(authority, dmSettings(data));
  if (operation !== 'dm-reach')
    throw new AccountError(404, 'Public profile operation not found.');
  keys(data, ['target']);
  return store.reach(authority, uuid(data['target']));
}
