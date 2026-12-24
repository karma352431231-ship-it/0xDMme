import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type { AttachmentApi } from '../attachments/index.ts';
import type { ProtectedGroupAuthority } from '../openmls-pilot/index.ts';
import { readDirectories } from '../peer-identity/index.ts';
import type { PeerIdentity } from '../peer-identity/index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import { GroupCache } from './cache.ts';
import type { GroupState } from './governance.ts';

export interface ProtectedGroupContextInput {
  authority: VaultAuthority;
  group: GroupState;
  identities: PeerIdentity;
  api: AttachmentApi;
  guard?: () => void;
}

function verifiedDirectories(
  input: ProtectedGroupContextInput,
  accounts: string[],
) {
  const { identities, api, group } = input;
  return readDirectories({
    accounts,
    identities,
    load: (requests) => {
      input.guard?.();
      return api('group-directory', {
        groupId: group.state.groupId,
        head: group.head,
        accounts: requests,
      });
    },
  });
}

/** Supply group governance and directory history through the existing verified authorities. */
export function protectedGroupContext(
  input: ProtectedGroupContextInput,
  preload: boolean,
): ProtectedGroupAuthority {
  const { authority, group } = input;
  const own = authority.session.accountId;
  const cache = new GroupCache(authority, group.state.groupId);
  const histories = new Map<string, Promise<readonly DirectoryEvent[]>>();
  histories.set(own, Promise.resolve(authority.events));
  let current: ReturnType<typeof verifiedDirectories> | null = null;
  const accounts = group.state.members
    .map(({ accountId }) => accountId)
    .filter((account) => account !== own);
  function history(account: string) {
    let value = histories.get(account);
    if (value) return value;
    const read =
      preload && accounts.includes(account)
        ? (current ??= verifiedDirectories(input, accounts))
        : verifiedDirectories(input, [account]);
    value = read.then((directories) => {
      const directory = directories.get(account);
      if (!directory) throw new Error('Protected group directory unavailable.');
      return directory.events;
    });
    histories.set(account, value);
    return value;
  }
  return {
    authority,
    group: group.state,
    history,
    ...(input.guard ? { guard: input.guard } : {}),
    async groupAt(head) {
      if (head === group.head) return group.state;
      const event = await cache.event(head);
      if (!event)
        throw new Error('Protected group membership period unavailable.');
      return event;
    },
  };
}
