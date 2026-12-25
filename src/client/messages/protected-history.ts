import { messageStates } from '../message-state/index.ts';
import type { ProtectedTextView } from '../openmls-pilot/index.ts';
import type { MessageView } from './message-view.ts';

interface ProtectedHistoryPort {
  read(
    peer: string,
    before: string | null,
    signal: AbortSignal,
  ): Promise<{ items: ProtectedTextView[]; next: string | null }>;
  /** Kept rows checked against the server moments ago, shown until the full
   * read of the conversation arrives. */
  instant?(peer: string): Promise<readonly ProtectedTextView[] | null>;
  available(): boolean;
  changed(): void;
  failed(error: unknown): void;
}

export function protectedMessageView(item: ProtectedTextView): MessageView {
  return {
    id: item.id,
    kind: item.kind,
    transport: 'openmls',
    own: item.own,
    peer: item.peer,
    text: item.text,
    hash: item.hash,
    sentAt: item.sentAt,
    sequence: item.sequence,
    author: item.author,
    ...(item.relation ? { relation: item.relation } : {}),
    ...(item.own ? { delivery: item.received ? 'received' : 'accepted' } : {}),
    state:
      item.own && !item.received
        ? messageStates.accepted
        : messageStates.received,
  };
}

interface OpenThread {
  peer: string;
  lifecycle: AbortController;
  latest: Map<string, MessageView>;
  older: Map<string, MessageView>;
  cursor: string | null;
  working: Promise<void> | null;
  following: Promise<void> | null;
  loaded: boolean;
  removing: Set<string>;
}

/** Projects only the selected pilot conversation and cancels its reads on leave. */
export class ProtectedHistory {
  private thread: OpenThread | null = null;
  private suspended: string | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly port: ProtectedHistoryPort;

  constructor(port: ProtectedHistoryPort) {
    this.port = port;
  }

  open(peer: string): void {
    if (this.thread?.peer === peer) {
      this.hint();
      return;
    }
    this.close();
    const thread: OpenThread = {
      peer,
      lifecycle: new AbortController(),
      latest: new Map(),
      older: new Map(),
      cursor: null,
      working: null,
      following: null,
      loaded: false,
      removing: new Set(),
    };
    this.thread = thread;
    this.showInstant(thread);
    this.poll(thread);
  }

  /** The checked kept page stands in only until the first full read lands. */
  private showInstant(thread: OpenThread): void {
    const instant = this.port.instant?.(thread.peer);
    if (!instant) return;
    void instant
      .then((items) => {
        if (
          !items?.length ||
          this.thread !== thread ||
          thread.lifecycle.signal.aborted ||
          thread.loaded ||
          thread.latest.size
        )
          return;
        thread.latest = new Map(
          items.map((item) => [item.id, protectedMessageView(item)]),
        );
        this.port.changed();
      })
      .catch(() => {
        // The full read follows and reports a lasting failure.
      });
  }

  close(): void {
    clearTimeout(this.timer);
    this.thread?.lifecycle.abort();
    this.thread = null;
    this.suspended = null;
  }

  /** An account change hides everything now; nothing is read until the same
   * conversation has been verified again. */
  suspend(): void {
    const peer = this.thread?.peer ?? this.suspended;
    this.close();
    this.suspended = peer;
  }

  /** The ordinary history of this peer was verified under current authority. */
  verified(peer: string | null): void {
    if (peer === null) return;
    if (peer === this.suspended) this.open(peer);
    else if (peer === this.thread?.peer && !this.thread.loaded) this.hint();
  }

  /** News, or the conversation reaching the screen, is read now instead of at
   * the next periodic turn. */
  hint(): void {
    void this.refresh().catch(() => {
      // The periodic turn reads again and reports a lasting failure.
    });
  }

  /** A read in progress may predate the news, so one more follows it; every
   * request made meanwhile shares that one. */
  refresh(): Promise<void> {
    const thread = this.thread;
    if (!thread) return Promise.resolve();
    if (!thread.working) return this.read(thread, false);
    const again = () => {
      thread.following = null;
      return this.read(thread, false);
    };
    thread.following ??= thread.working.then(again, again);
    return thread.following;
  }

  get olderAvailable(): boolean {
    return !!this.thread?.cursor;
  }

  older(): Promise<void> {
    const thread = this.thread;
    return thread?.cursor ? this.read(thread, true) : Promise.resolve();
  }

  get expectingOwnRemoval(): boolean {
    return !!this.thread?.removing.size;
  }

  invalidated(): void {
    const peer = this.thread?.peer;
    if (!peer) return;
    this.close();
    this.port.changed();
    this.open(peer);
  }

  async remove(view: MessageView, work: () => Promise<void>): Promise<void> {
    const thread = this.thread;
    if (!thread || !this.ownsCurrentRow(thread, view))
      throw new Error('Own protected message is unavailable.');
    if (thread.removing.has(view.id))
      throw new Error('Protected message removal is in progress.');
    thread.removing.add(view.id);
    try {
      await thread.working;
      thread.lifecycle.signal.throwIfAborted();
      await work();
      thread.latest.delete(view.id);
      thread.older.delete(view.id);
      if (!thread.lifecycle.signal.aborted) this.port.changed();
    } finally {
      thread.removing.delete(view.id);
    }
  }

  private ownsCurrentRow(thread: OpenThread, view: MessageView): boolean {
    const message = thread.latest.get(view.id) ?? thread.older.get(view.id);
    return (
      view.peer === thread.peer &&
      message?.own === true &&
      message.hash === view.hash
    );
  }

  captureMedia(view: MessageView): {
    view: MessageView;
    signal: AbortSignal;
    guard: () => void;
  } {
    const thread = this.thread;
    const message = thread?.latest.get(view.id) ?? thread?.older.get(view.id);
    if (
      !thread ||
      !message ||
      thread.peer !== view.peer ||
      message.hash !== view.hash ||
      message.kind !== 'attachment'
    )
      throw new Error('Protected attachment is unavailable.');
    const signal = thread.lifecycle.signal;
    const guard = () => {
      signal.throwIfAborted();
      const current = thread.latest.get(view.id) ?? thread.older.get(view.id);
      if (current?.hash !== message.hash)
        throw new Error('Protected attachment is unavailable.');
    };
    return { view: message, signal, guard };
  }

  combine(
    other: readonly MessageView[] | null,
    peer: string | undefined,
  ): readonly MessageView[] | null {
    const thread = this.thread;
    if (
      !thread ||
      thread.peer !== peer ||
      (!thread.latest.size && !thread.older.size)
    )
      return other;
    const views = new Map([...thread.older, ...thread.latest]);
    for (const item of other ?? [])
      if (!views.has(item.id)) views.set(item.id, item);
    return [...views.values()].sort(
      (a, b) => (a.sentAt ?? 0) - (b.sentAt ?? 0),
    );
  }

  private poll(thread: OpenThread): void {
    if (thread.lifecycle.signal.aborted) return;
    void this.read(thread, false)
      .catch((error: unknown) => {
        if (
          (!thread.loaded || thread.latest.size === 0) &&
          !thread.lifecycle.signal.aborted
        )
          this.port.failed(error);
      })
      .finally(() => {
        if (!thread.lifecycle.signal.aborted)
          this.timer = setTimeout(() => this.poll(thread), 2500);
      });
  }

  private read(thread: OpenThread, older: boolean): Promise<void> {
    if (thread.working) return thread.working;
    if (
      !this.port.available() ||
      thread.lifecycle.signal.aborted ||
      thread.removing.size
    )
      return Promise.resolve();
    const before = older ? thread.cursor : null;
    const work = this.port
      .read(thread.peer, before, thread.lifecycle.signal)
      .then((page) => {
        if (thread.lifecycle.signal.aborted) return;
        this.replacePage(thread, page, older);
      })
      .finally(() => {
        if (thread.working === work) thread.working = null;
      });
    thread.working = work;
    return work;
  }

  private replacePage(
    thread: OpenThread,
    page: Awaited<ReturnType<ProtectedHistoryPort['read']>>,
    older: boolean,
  ): void {
    thread.loaded = true;
    const latest = new Map(
      page.items.map((item) => [item.id, protectedMessageView(item)]),
    );
    if (older) {
      for (const [id, item] of latest) thread.older.set(id, item);
      thread.cursor = page.next;
    } else {
      const initialized = thread.latest.size > 0;
      for (const item of latest.values()) {
        if (item.relation && thread.older.has(item.relation.id))
          thread.older.set(item.id, item);
      }
      thread.latest = latest;
      if (!initialized || !thread.older.size) thread.cursor = page.next;
    }
    this.port.changed();
  }
}
