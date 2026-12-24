import {
  loadingPresentation,
  timedLoad,
} from '../chat-sync-diagnostics/index.ts';
import type { LoadTrace } from '../chat-sync-diagnostics/index.ts';
import type { VaultWorkOptions } from '../vault-authority/index.ts';
import type { Contacts } from '../contacts/index.ts';
import type { Peer } from '../../shared/contacts/index.ts';
import type { ContactDirectory } from '../contacts/index.ts';
import type { Messages } from './controller.ts';
import type { ContactAvailability } from './contact-availability.ts';

export type ConversationPeer = Peer & { localOnly?: boolean };
interface DirectorySources {
  agenda: Pick<ContactDirectory, 'load' | 'prepare' | 'clear' | 'more'>;
  contacts: Pick<Contacts, 'list'>;
  archivedPeers: Messages['archivedPeers'];
  availability?: Pick<ContactAvailability, 'listed' | 'clear'>;
  changed: (peers: readonly ConversationPeer[]) => void;
}
/** Bounded directory pages. The agenda never grants conversation authority. */
export class MessageDirectory {
  private readonly loading = loadingPresentation('conversation-list');
  private values: readonly ConversationPeer[] = [];
  private generation = 0;
  private archivedAfter: string | null = null;
  private remoteMore = true;
  private archivedMore = true;
  private readonly sources: DirectorySources;
  constructor(sources: DirectorySources) {
    this.sources = sources;
  }
  get peers(): readonly ConversationPeer[] {
    return this.values;
  }
  hasMore(online: boolean): boolean {
    return (
      this.sources.agenda.more ||
      this.archivedMore ||
      (online && this.remoteMore)
    );
  }
  clear(): void {
    this.loading.cancel();
    this.generation++;
    this.sources.agenda.clear();
    this.sources.availability?.clear();
    this.values = [];
    this.archivedAfter = null;
    this.remoteMore = this.archivedMore = true;
  }
  private guard(current: number): void {
    if (current !== this.generation) throw new Error('Session changed.');
  }
  async refresh(
    more = false,
    online = true,
    work: VaultWorkOptions = {},
  ): Promise<void> {
    const current = this.generation;
    await this.loading.run((trace) => this.load({ more, online, work }, trace));
    this.guard(current);
    this.sources.changed(this.values);
  }
  presented(host: HTMLElement | null): void {
    this.loading.presented(host);
  }
  private async load(
    {
      more,
      online,
      work,
    }: { more: boolean; online: boolean; work: VaultWorkOptions },
    trace: LoadTrace | undefined,
  ): Promise<number> {
    const current = this.generation;
    if (!more) {
      this.archivedAfter = null;
      this.archivedMore = true;
      if (online) this.remoteMore = true;
    }
    const results = await Promise.allSettled([
      timedLoad(trace, 'agenda', () => this.sources.agenda.load(more, work)),
      timedLoad(trace, 'permissions', () =>
        this.approvedPage(more, online, work),
      ),
      timedLoad(trace, 'archive', () =>
        this.archivedMore
          ? this.sources.archivedPeers(this.archivedAfter, work)
          : Promise.resolve({ items: [] as Peer[], next: null }),
      ),
    ]);
    this.guard(current);
    directoryResult(results[0]);
    const page = directoryResult(results[1]),
      local = directoryResult(results[2]);
    const peers = this.combine(page.items, local.items, more || !online);
    await timedLoad(trace, 'identities', () =>
      this.sources.agenda.prepare(peers),
    );
    this.guard(current);
    this.archivedAfter = local.next;
    this.archivedMore = local.next !== null;
    if (online) {
      this.remoteMore = page.next !== null;
      this.reportApproved(page, more);
    }
    this.values = peers;
    return peers.length;
  }
  /** A first page without continuation is the whole approved list. */
  private reportApproved(
    page: {
      items: readonly Peer[];
      next: string | null;
    },
    more: boolean,
  ): void {
    this.sources.availability?.listed({
      known: this.values
        .filter((peer) => !peer.localOnly)
        .map((peer) => peer.accountId),
      approved: page.items.map((peer) => peer.accountId),
      complete: !more && page.next === null,
    });
  }
  private approvedPage(
    more: boolean,
    online: boolean,
    work: VaultWorkOptions,
  ): Promise<{ items: Peer[]; next: string | null }> {
    if (!online || !this.remoteMore)
      return Promise.resolve({ items: [], next: null });
    return this.sources.contacts.list('approved', more, work);
  }
  private combine(
    approved: readonly Peer[],
    archived: readonly Peer[],
    retain: boolean,
  ): ConversationPeer[] {
    const combined = new Map<string, ConversationPeer>(
      retain ? this.values.map((peer) => [peer.accountId, peer]) : [],
    );
    for (const peer of archived)
      if (!combined.has(peer.accountId))
        combined.set(peer.accountId, { ...peer, localOnly: true });
    for (const peer of approved) combined.set(peer.accountId, peer);
    return [...combined.values()];
  }
}

function directoryResult<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') {
    const error: unknown = result.reason;
    throw error;
  }
  return result.value;
}
