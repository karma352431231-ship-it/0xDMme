import type { DirectoryEvent } from '../../shared/devices/index.ts';
import type { GroupEvent } from '../../shared/groups/index.ts';
import type { GroupHistoryHeader } from '../../shared/openmls-pilot/group-archive-message.ts';
import type { ProtectedGroupIndexRecord } from '../../shared/openmls-pilot/group-index.ts';
import type { VaultAuthority } from '../vault-authority/index.ts';
import {
  prepareProtectedGroupOnce,
  openProtectedGroupOnce,
} from './group-view-once.ts';
import type { GroupOnceDraft } from './group-view-once.ts';
import { ensureGroupArchiveEpoch } from './group-archive-client.ts';
import { readIndexedProtectedGroupText } from './group-conversation-read.ts';
import { sendProtectedGroupText } from './group-conversation-send.ts';
import { advanceGroupAdmission } from './group-session-publication.ts';
import type { GroupSessionSyncInput } from './group-session-sync.ts';
import type { ConversationPort } from './conversation-authority.ts';
import type { PilotConversations } from './conversations.ts';

export interface ProtectedGroupAuthority {
  authority: VaultAuthority;
  group: GroupEvent;
  history(accountId: string): Promise<readonly DirectoryEvent[]>;
  groupAt(head: string): Promise<GroupEvent>;
  signal?: AbortSignal;
  guard?: () => void;
}

/** Owns protected group operations and cancels them when the account changes. */
export class PilotGroups {
  private readonly port: ConversationPort;
  private readonly devices: Pick<PilotConversations, 'activate'>;
  private lifecycle = new AbortController();

  constructor(
    port: ConversationPort,
    devices: Pick<PilotConversations, 'activate'>,
  ) {
    this.port = port;
    this.devices = devices;
  }

  fork(): PilotGroups {
    return new PilotGroups(this.port, this.devices);
  }

  clear(): void {
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
  }

  private async context(
    input: ProtectedGroupAuthority,
  ): Promise<GroupSessionSyncInput> {
    const { authority, group } = input;
    const signal = input.signal
      ? AbortSignal.any([input.signal, this.lifecycle.signal])
      : this.lifecycle.signal;
    const guard = () => {
      signal.throwIfAborted();
      input.guard?.();
    };
    guard();
    await this.devices.activate(authority, signal);
    const runtime = await this.port.runtime();
    guard();
    return {
      runtime,
      group,
      local: authority.session,
      history: (account) => {
        guard();
        return input.history(account);
      },
      groupAt: (head) => {
        guard();
        return input.groupAt(head);
      },
      request: (operation, payload) => {
        guard();
        return this.port.request(
          authority,
          { operation, directory: authority.directory, ...payload },
          signal,
        );
      },
    };
  }

  async prepare(input: ProtectedGroupAuthority): Promise<boolean> {
    const context = await this.context(input);
    const progress = await advanceGroupAdmission(context);
    await ensureGroupArchiveEpoch(context);
    return progress.more;
  }

  async send(
    input: ProtectedGroupAuthority & { id: string } & (
        | { text: string; header: GroupHistoryHeader; prepare?: never }
        | {
            prepare: () => Promise<{
              text: string;
              header: GroupHistoryHeader;
            }>;
            text?: never;
            header?: never;
          }
      ),
  ) {
    const context = await this.context(input);
    if (input.prepare)
      return sendProtectedGroupText({
        ...context,
        id: input.id,
        text: '',
        prepare: input.prepare,
      });
    return sendProtectedGroupText({
      ...context,
      id: input.id,
      text: input.text,
      header: input.header,
    });
  }

  async sendOnce(
    input: ProtectedGroupAuthority,
    draft: GroupOnceDraft,
    present: (text: string) => string,
  ) {
    const context = await this.context(input);
    return sendProtectedGroupText({
      ...context,
      id: draft.id,
      text: '',
      async prepare(epoch) {
        const once = await prepareProtectedGroupOnce(
          context,
          epoch.scope,
          draft,
        );
        return {
          text: present(once.text),
          header: { kind: 'text', viewOnce: { hash: once.hash } },
        };
      },
    });
  }

  async openOnce(
    input: Omit<Parameters<typeof openProtectedGroupOnce>[0], 'runtime'>,
  ) {
    const runtime = await this.port.runtime();
    this.lifecycle.signal.throwIfAborted();
    return openProtectedGroupOnce({ ...input, runtime });
  }

  async read(
    input: ProtectedGroupAuthority,
    packets: readonly ProtectedGroupIndexRecord[],
  ) {
    return readIndexedProtectedGroupText(await this.context(input), packets);
  }
}
