import { conversationPreview } from '../conversation-preview/index.ts';
import type { ConversationPreview } from '../conversation-preview/index.ts';
import { dailyViews } from '../daily-text/index.ts';
import { messageApi } from '../message-api/index.ts';
import type {
  LatestMessage,
  PilotConversations,
  ProtectedTextView,
} from '../openmls-pilot/index.ts';
import { AccountError } from '../../shared/account/index.ts';
import { withSigner } from '../vault-authority/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';
import { protectedMessageView } from './protected-history.ts';
import type { MessageView } from './message-view.ts';

interface ProtectedPreviewPort {
  /** The newest protected message of up to 16 conversations, newest first. */
  latest(peers: readonly string[]): Promise<readonly LatestMessage[]>;
  /** The newest protected message of one conversation, with its edits. */
  read(peer: string): Promise<readonly ProtectedTextView[]>;
  /** The latest pages this device kept for these conversations. */
  kept?(
    peers: readonly string[],
  ): Promise<ReadonlyMap<string, readonly ProtectedTextView[]>>;
  /** Which of these own messages the recipient reported as read. */
  receipts(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Asks for another list read when this one left conversations behind. */
  more(): void;
  /** Rows read ahead that no other message follows, to show at once. */
  early?(rows: ReadonlyMap<string, ConversationPreview>): void;
  /** Runs after the rows were read. Keeping this device ready to receive does
   * not hold the list back. */
  settled?(): void;
}

/** Whether the rows could be read. */
type RowsRead = Promise<boolean>;

interface PreparedRows {
  peers: ReadonlySet<string>;
  at: number;
  work: RowsRead;
  /** One list read uses it; the next one asks again. */
  taken: boolean;
  outdated: boolean;
}

interface Held {
  revision: string;
  preview: ConversationPreview | null;
  /** A failed read keeps the earlier row and waits before another attempt. */
  retryAt?: number;
}

const readsPerTurn = 8;
const retryAfter = 30_000;
const followDelay = 1000;
// Rows read ahead of the list serve it only while they are this recent.
const preparedFor = 5000;

/** The conversation list shows one row per contact, while a contact can have
 * messages in both formats. This holds the newest protected one of each. */
export class ProtectedPreviews {
  private readonly held = new Map<string, Held>();
  private readonly port: ProtectedPreviewPort;
  private generation = 0;
  private following: ReturnType<typeof setTimeout> | undefined;
  private prepared: PreparedRows | undefined;
  /** The newest read owns the held rows; an older one stops writing them. */
  private running: RowsRead | undefined;
  private turn = 0;
  /** The last read left conversations for another list read. */
  private remaining = false;

  constructor(port: ProtectedPreviewPort) {
    this.port = port;
  }

  clear(): void {
    this.generation++;
    this.held.clear();
    this.outdated();
    clearTimeout(this.following);
    this.following = undefined;
  }

  /** News may be a protected message in a conversation that is not open. One
   * question covers a burst, and only an actual change rereads the list. */
  follow(peers: () => readonly string[]): void {
    this.outdated();
    if (this.following !== undefined) return;
    this.following = setTimeout(() => {
      this.following = undefined;
      void this.ask(peers()).catch(() => {
        // The next change or list read asks again.
      });
    }, followDelay);
  }

  private async ask(peers: readonly string[]): Promise<void> {
    const generation = this.generation;
    for (let offset = 0; offset < peers.length; offset += 16) {
      const turn = peers.slice(offset, offset + 16);
      const latest = await this.port.latest(turn);
      if (generation !== this.generation) return;
      const present = new Set(latest.map(({ peer }) => peer));
      const removed = turn.some(
        (peer) => !present.has(peer) && this.held.get(peer)?.preview,
      );
      if (removed || latest.some((item) => this.changed(item)))
        return this.port.more();
    }
  }

  /** The open conversation already verified its rows, so its list row follows
   * them, also after the conversation closes. */
  observe(peer: string, rows: readonly MessageView[] | null): void {
    const newest = newestRow(rows ?? []);
    if (!newest) {
      this.held.delete(peer);
      return;
    }
    const earlier = this.held.get(peer)?.preview;
    const { preview, revision } = newest;
    const read = earlier?.id === preview.id && earlier.read;
    this.held.set(peer, { revision, preview: { ...preview, read } });
  }

  /** Both formats share one acceptance order. */
  newest(
    peer: string,
    other: ConversationPreview | null,
  ): ConversationPreview | null {
    const own = this.held.get(peer)?.preview ?? null;
    if (!own || !other) return own ?? other;
    return own.sequence > other.sequence ? own : other;
  }

  /** Something changed since the rows were read ahead: the list asks again. */
  outdated(): void {
    if (this.prepared) this.prepared.outdated = true;
  }

  /** Starts reading the rows as soon as the contacts are known, alongside the
   * rest of the startup. The next merge uses this read. */
  prepare(peers: readonly string[]): void {
    if (!peers.length) return;
    this.outdated();
    const prepared: PreparedRows = {
      peers: new Set(peers),
      at: Date.now(),
      work: this.attempt(peers, (latest) => {
        if (!prepared.outdated) this.showEarly(latest);
      }),
      taken: false,
      outdated: false,
    };
    this.prepared = prepared;
  }

  /** Only rows at the revision the server just named; one still being read
   * could show a message that is gone. */
  private showEarly(latest: readonly LatestMessage[]): void {
    const rows = new Map<string, ConversationPreview>();
    for (const { peer, revision, newest } of latest) {
      const held = this.held.get(peer);
      if (newest && held?.preview && held.revision === revision)
        rows.set(peer, held.preview);
    }
    if (rows.size) this.port.early?.(rows);
  }

  /** Both formats are read side by side. Protected rows never hide the others:
   * without them the list still opens, and the conversation itself reports why
   * protected messages are missing. */
  async merge(
    peers: readonly string[],
    others: Promise<ReadonlyMap<string, ConversationPreview>>,
  ): Promise<Map<string, ConversationPreview>> {
    const generation = this.generation;
    const [ordinary, read] = await Promise.all([
      others,
      this.newestRead(this.takePrepared(peers) ?? this.attempt(peers)),
    ]);
    if (this.remaining) this.port.more();
    this.remaining = false;
    this.port.settled?.();
    if (!read && generation !== this.generation) return new Map(ordinary);
    const result = new Map(ordinary);
    for (const peer of peers) {
      const preview = this.newest(peer, ordinary.get(peer) ?? null);
      if (preview) result.set(peer, preview);
    }
    return result;
  }

  private takePrepared(peers: readonly string[]): RowsRead | undefined {
    const { prepared } = this;
    if (!prepared || prepared.outdated || prepared.taken) return;
    const serves =
      Date.now() - prepared.at < preparedFor &&
      peers.every((peer) => prepared.peers.has(peer));
    if (serves) prepared.taken = true;
    else prepared.outdated = true;
    return serves ? prepared.work : undefined;
  }

  private attempt(
    peers: readonly string[],
    ready?: (latest: readonly LatestMessage[]) => void,
  ): RowsRead {
    const work = this.refresh(peers, ready).then(
      () => true,
      () => false,
    );
    this.running = work;
    return work;
  }

  /** A read overtaken by a newer one waits for it, so the list never shows
   * the rows of an unfinished read. */
  private async newestRead(work: RowsRead): RowsRead {
    let awaited = work;
    let read = await work;
    while (this.running && this.running !== awaited) {
      awaited = this.running;
      read = await awaited;
    }
    return read;
  }

  private async refresh(
    peers: readonly string[],
    ready?: (latest: readonly LatestMessage[]) => void,
  ): Promise<void> {
    const generation = this.generation;
    const turn = ++this.turn;
    const current = () => generation === this.generation && turn === this.turn;
    let reads = readsPerTurn;
    let remaining = false;
    for (let offset = 0; offset < peers.length; offset += 16) {
      const asked = peers.slice(offset, offset + 16);
      const latest = await this.port.latest(asked);
      if (!current()) return;
      this.forgetMissing(asked, latest);
      const changed = latest.filter((item) => this.changed(item));
      await this.readRows(changed.slice(0, reads), current, () =>
        ready?.(latest),
      );
      if (!current()) return;
      remaining ||= changed.length > reads;
      reads -= Math.min(reads, changed.length);
      await this.updateReceipts(asked, current);
    }
    if (current()) this.remaining = remaining;
  }

  /** `ready` runs when rows can be shown: first the ones this device kept, so
   * they do not wait for the conversations that need a full read. */
  private async readRows(
    items: readonly LatestMessage[],
    current: () => boolean,
    ready: () => void,
  ): Promise<void> {
    const unread = await this.readKept(items, current);
    if (!current()) return;
    ready();
    for (const item of unread) {
      await this.readServer(item, current);
      if (!current()) return;
    }
    if (unread.length) ready();
  }

  private forgetMissing(
    peers: readonly string[],
    latest: readonly LatestMessage[],
  ): void {
    const present = new Set(latest.map(({ peer }) => peer));
    for (const peer of peers) if (!present.has(peer)) this.held.delete(peer);
  }

  private changed({ peer, revision }: LatestMessage): boolean {
    const held = this.held.get(peer);
    if (held?.revision !== revision) return true;
    return held.retryAt !== undefined && Date.now() >= held.retryAt;
  }

  /** Uses the kept pages and returns the conversations they cannot answer. */
  private async readKept(
    items: readonly LatestMessage[],
    current: () => boolean,
  ): Promise<LatestMessage[]> {
    if (!items.length) return [];
    const pages = await this.port
      .kept?.(items.map(({ peer }) => peer))
      .catch(() => undefined);
    if (!current()) return [];
    return items.filter((item) => {
      const preview = keptRow(item, pages?.get(item.peer));
      if (preview)
        this.held.set(item.peer, { revision: item.revision, preview });
      return !preview;
    });
  }

  private async readServer(
    item: LatestMessage,
    current: () => boolean,
  ): Promise<void> {
    const { peer, revision } = item;
    try {
      const views = (await this.port.read(peer)).map(protectedMessageView);
      if (!current()) return;
      const preview = newestRow(views)?.preview ?? null;
      this.held.set(peer, { revision, preview });
    } catch {
      if (!current()) return;
      const preview = this.held.get(peer)?.preview ?? null;
      this.held.set(peer, {
        revision,
        // A row that is no longer the newest one must not come back.
        preview: preview?.id === item.id ? preview : null,
        retryAt: Date.now() + retryAfter,
      });
    }
  }

  private async updateReceipts(
    peers: readonly string[],
    current: () => boolean,
  ): Promise<void> {
    const waiting = peers.flatMap((peer) => {
      const preview = this.held.get(peer)?.preview;
      return preview?.own && !preview.read ? [{ peer, preview }] : [];
    });
    if (!waiting.length) return;
    const read = await this.port.receipts(
      waiting.map(({ preview }) => preview.id),
    );
    if (!current()) return;
    for (const { peer, preview } of waiting) {
      const held = this.held.get(peer);
      if (held?.preview === preview && read.has(preview.id))
        held.preview = { ...preview, read: true };
    }
  }
}

/** The kept page answers for the row only when it holds the very message
 * the server names, at the same revision. */
function keptRow(
  item: LatestMessage,
  items: readonly ProtectedTextView[] | undefined,
): ConversationPreview | null {
  if (!items) return null;
  const newest = newestRow(items.map(protectedMessageView));
  return newest?.preview.id === item.id && newest.revision === item.revision
    ? newest.preview
    : null;
}

/** The revision matches the server's: the message or its latest change. */
function newestRow(
  rows: readonly MessageView[],
): { revision: string; preview: ConversationPreview } | null {
  let newest: ReturnType<typeof dailyViews<MessageView>>[number] | undefined;
  for (const row of dailyViews(rows))
    if (!newest || (row.sequence ?? 0) > (newest.sequence ?? 0)) newest = row;
  if (!newest) return null;
  const { id, content } = newest;
  const sequences = rows
    .filter((row) => row.id === id || row.relation?.id === id)
    .map((row) => row.sequence ?? 0);
  return {
    revision: String(Math.max(...sequences)),
    preview: conversationPreview({ ...newest, displayText: content.text }),
  };
}

const readDeadline = 45_000;

/** Connects the list rows to the account's own device and current session. */
export function accountProtectedPreviews(input: {
  access: VaultAccess;
  pilot: PilotConversations | undefined;
  read: (
    peer: string,
    signal: AbortSignal,
  ) => Promise<{ items: readonly ProtectedTextView[] }>;
  kept: (
    peers: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly ProtectedTextView[]>>;
  more: () => void;
  early: (rows: ReadonlyMap<string, ConversationPreview>) => void;
}): ProtectedPreviews | undefined {
  const { access, pilot, read, kept, more, early } = input;
  if (!pilot) return;
  const deadline = () => AbortSignal.timeout(readDeadline);
  return new ProtectedPreviews({
    latest: async (peers) => {
      try {
        return await withSigner(access, (authority) =>
          pilot.latest(authority, peers, deadline()),
        );
      } catch (error: unknown) {
        if (!(error instanceof AccountError) || error.status !== 403)
          throw error;
        // A device that was not enrolled yet is enrolled first.
        return access.withVault(false, async (authority) => {
          await pilot.activate(authority, deadline());
          return pilot.latest(authority, peers, deadline());
        });
      }
    },
    read: async (peer) => (await read(peer, deadline())).items,
    kept,
    receipts: async (ids) => {
      const signal = deadline();
      const value = await withSigner(access, (authority) =>
        messageApi(
          authority,
          'daily-receipts',
          { ids },
          { signal, guard: () => signal.throwIfAborted() },
        ),
      );
      if (!Array.isArray(value)) throw new Error('Invalid confirmations.');
      return new Set(value as string[]);
    },
    more,
    early,
    settled: () => {
      access
        .withVault(false, (authority) => pilot.activate(authority, deadline()))
        .catch(() => {
          // The pilot reports a missing recovery code; the next list read or
          // conversation tries anything else again.
        });
    },
  });
}
