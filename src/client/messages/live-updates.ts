import type { LiveChangeCategory } from '../../shared/live-changes/index.ts';
import { isLiveChangeCategory } from '../../shared/live-changes/index.ts';
import type {
  LiveControlEvent,
  LiveEvent,
  LiveUpdate,
} from '../message-live/index.ts';
import type { VaultWorkOptions } from '../vault-authority/index.ts';
import type { HistoryKind } from './preparation.ts';

interface MessageLivePorts {
  selected: () => HistoryKind | null;
  visible: () => boolean;
  invalidate: (event: LiveControlEvent) => void;
  /** A private append arrived; retained verified windows stay reusable. */
  appended: () => void;
  request: (
    update: LiveUpdate,
    work: VaultWorkOptions,
    scope?: HistoryKind,
  ) => void;
  inbox: (scope: HistoryKind) => void;
  receive: (scope: HistoryKind) => void;
  projection: (work: VaultWorkOptions, scope: HistoryKind) => void;
  counters: (scope: HistoryKind) => void;
  previews: () => void;
  /** A contact may be able to receive what it refused before. */
  recipients: () => void;
  external: (event: LiveEvent) => void;
}

const messageScopes = new Map<LiveChangeCategory, HistoryKind>([
  ['private-messages', 'direct'],
  ['group-messages', 'groups'],
]);
const receiptScopes = new Map<LiveChangeCategory, HistoryKind>([
  ['private-receipts', 'direct'],
  ['group-receipts', 'groups'],
]);

/** Only routing/scheduling lives here. Domain readers still own authorization,
 * verification and publication; unrelated hints cannot initiate their work. */
export class MessageLiveUpdates {
  private readonly ports: MessageLivePorts;
  constructor(ports: MessageLivePorts) {
    this.ports = ports;
  }

  event(event: LiveEvent): void {
    if (isLiveChangeCategory(event)) this.category(event);
    else this.control(event);
    this.ports.external(event);
  }
  private work(): VaultWorkOptions {
    return this.ports.selected() && this.ports.visible()
      ? { priority: 'interactive' }
      : {};
  }
  private category(event: LiveChangeCategory): void {
    const scope = messageScopes.get(event);
    if (scope) return this.message(scope);
    const receipts = receiptScopes.get(event);
    if (receipts) return this.receipts(receipts);
    if (event === 'contacts' || event === 'vault') {
      this.ports.invalidate('changed');
      this.ports.request('refresh', this.work());
      if (event === 'contacts') this.ports.recipients();
    }
  }
  private message(scope: HistoryKind): void {
    // One account receiver owns ordinary private content, including the open
    // chat; the selected conversation never runs a second reader for it.
    if (scope === 'direct') {
      this.ports.appended();
      this.ports.receive('direct');
      return;
    }
    if (this.ports.selected() === scope && this.ports.visible())
      this.ports.request('probe', this.work(), scope);
    else this.ports.inbox(scope);
  }
  private receipts(scope: HistoryKind): void {
    if (this.ports.selected() === scope && this.ports.visible())
      this.ports.projection(this.work(), scope);
    else {
      this.ports.counters(scope);
      if (scope === 'direct') this.ports.previews();
    }
  }
  private control(event: LiveControlEvent): void {
    if (event === 'call') return;
    this.ports.invalidate(event);
    const update = ['changed', 'ready', 'removed'].includes(event)
      ? 'probe'
      : 'refresh';
    const work = event === 'changed' || event === 'removed' ? this.work() : {};
    this.ports.request(update, work);
    // An announcement made while this device was away is not repeated.
    if (event === 'ready') this.ports.recipients();
  }
}
