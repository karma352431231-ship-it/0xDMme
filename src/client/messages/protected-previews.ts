import { conversationPreview } from '../conversation-preview/index.ts';
import type { ConversationPreview } from '../conversation-preview/index.ts';
import { dailyViews } from '../daily-text/index.ts';
import { messageApi } from '../message-api/index.ts';
import type {
  LatestMessage,
  PilotConversations,
  ProtectedTextView,
} from '../openmls-pilot/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';
import { protectedMessageView } from './protected-history.ts';
import type { MessageView } from './message-view.ts';

interface ProtectedPreviewPort {
  /** The newest protected message of up to 16 conversations, newest first. */
  latest(peers: readonly string[]): Promise<readonly LatestMessage[]>;
  /** The newest protected message of one conversation, with its edits. */
  read(peer: string): Promise<readonly ProtectedTextView[]>;
  /** The latest page this device kept for the conversation, if any. */
  kept?(peer: string): Promise<readonly ProtectedTextView[] | null>;
  /** Which of these own messages the recipient reported as read. */
  receipts(ids: readonly string[]): Promise<ReadonlySet<string>>;
  /** Asks for another list read when this one left conversations behind. */
  more(): void;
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

/** The conversation list shows one row per contact, while a contact can have
 * messages in both formats. This holds the newest protected one of each. */
export class ProtectedPreviews {
  private readonly held = new Map<string, Held>();
  private readonly port: ProtectedPreviewPort;
  private generation = 0;
  private following: ReturnType<typeof setTimeout> | undefined;

  constructor(port: ProtectedPreviewPort) {
    this.port = port;
  }

  clear(): void {
    this.generation++;
    this.held.clear();
    clearTimeout(this.following);
    this.following = undefined;
  }

  /** News may be a protected message in a conversation that is not open. One
   * question covers a burst, and only an actual change rereads the list. */
  follow(peers: () => readonly string[]): void {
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

  /** Protected rows never hide the others: without them the list still opens,
   * and the conversation itself reports why protected messages are missing. */
  async merge(
    peers: readonly string[],
    ordinary: ReadonlyMap<string, ConversationPreview>,
  ): Promise<Map<string, ConversationPreview>> {
    const generation = this.generation;
    try {
      await this.refresh(peers);
    } catch {
      if (generation !== this.generation) return new Map(ordinary);
    }
    const result = new Map(ordinary);
    for (const peer of peers) {
      const preview = this.newest(peer, ordinary.get(peer) ?? null);
      if (preview) result.set(peer, preview);
    }
    return result;
  }

  private async refresh(peers: readonly string[]): Promise<void> {
    const generation = this.generation;
    let reads = readsPerTurn;
    let remaining = false;
    for (let offset = 0; offset < peers.length; offset += 16) {
      const turn = peers.slice(offset, offset + 16);
      const latest = await this.port.latest(turn);
      if (generation !== this.generation) return;
      this.forgetMissing(turn, latest);
      const changed = latest.filter((item) => this.changed(item));
      for (const item of changed.slice(0, reads)) {
        await this.read(item, generation);
        if (generation !== this.generation) return;
      }
      remaining ||= changed.length > reads;
      reads -= Math.min(reads, changed.length);
      await this.updateReceipts(turn, generation);
    }
    if (remaining && generation === this.generation) this.port.more();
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

  private async read(item: LatestMessage, generation: number): Promise<void> {
    const { peer, revision } = item;
    const kept = await this.keptRow(item);
    if (generation !== this.generation) return;
    if (kept) this.held.set(peer, { revision, preview: kept });
    else await this.readServer(item, generation);
  }

  private async readServer(
    item: LatestMessage,
    generation: number,
  ): Promise<void> {
    const { peer, revision } = item;
    try {
      const views = (await this.port.read(peer)).map(protectedMessageView);
      if (generation !== this.generation) return;
      const preview = newestRow(views)?.preview ?? null;
      this.held.set(peer, { revision, preview });
    } catch {
      if (generation !== this.generation) return;
      const preview = this.held.get(peer)?.preview ?? null;
      this.held.set(peer, {
        revision,
        // A row that is no longer the newest one must not come back.
        preview: preview?.id === item.id ? preview : null,
        retryAt: Date.now() + retryAfter,
      });
    }
  }

  /** The kept page answers for the row only when it holds the very message
   * the server names, at the same revision. */
  private async keptRow(
    item: LatestMessage,
  ): Promise<ConversationPreview | null> {
    const items = await this.port.kept?.(item.peer).catch(() => null);
    if (!items) return null;
    const newest = newestRow(items.map(protectedMessageView));
    return newest?.preview.id === item.id && newest.revision === item.revision
      ? newest.preview
      : null;
  }

  private async updateReceipts(
    peers: readonly string[],
    generation: number,
  ): Promise<void> {
    const waiting = peers.flatMap((peer) => {
      const preview = this.held.get(peer)?.preview;
      return preview?.own && !preview.read ? [{ peer, preview }] : [];
    });
    if (!waiting.length) return;
    const read = await this.port.receipts(
      waiting.map(({ preview }) => preview.id),
    );
    if (generation !== this.generation) return;
    for (const { peer, preview } of waiting) {
      const held = this.held.get(peer);
      if (held?.preview === preview && read.has(preview.id))
        held.preview = { ...preview, read: true };
    }
  }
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
    peer: string,
  ) => Promise<{ items: readonly ProtectedTextView[] } | null>;
  more: () => void;
}): ProtectedPreviews | undefined {
  const { access, pilot, read, kept, more } = input;
  if (!pilot) return;
  const deadline = () => AbortSignal.timeout(readDeadline);
  return new ProtectedPreviews({
    latest: (peers) =>
      access.withVault(false, (authority) =>
        pilot.latest(authority, peers, deadline()),
      ),
    read: async (peer) => (await read(peer, deadline())).items,
    kept: async (peer) => (await kept(peer))?.items ?? null,
    receipts: async (ids) => {
      const signal = deadline();
      const value = await access.withVault(false, (authority) =>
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
  });
}
