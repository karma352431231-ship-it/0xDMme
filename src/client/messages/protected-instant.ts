import type {
  PilotConversations,
  ProtectedTextView,
} from '../openmls-pilot/index.ts';
import { withSigner } from '../vault-authority/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';

interface ProtectedInstantPort {
  /** The pages this device kept for these conversations; local only. */
  kept(
    peers: readonly string[],
  ): Promise<ReadonlyMap<string, readonly ProtectedTextView[]>>;
  /** Which of these rows the account still shows. */
  present(
    rows: readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlySet<string>>;
}

interface CheckedPage {
  items: readonly ProtectedTextView[];
  at: number;
}

// A check stands for the server for this long; older ones are asked again.
const checkedFor = 15_000;
// One early check covers the first conversations of the list.
const earlyConversations = 8;
const checkDeadline = 8_000;
const heldPages = 32;

/** Owns the kept pages that were checked against the server moments ago, so a
 * conversation opens at once from them. A message deleted or removed while
 * the app was closed is never among them; one deleted after the check leaves
 * at the next read, as on an open conversation. New and edited messages come
 * with the full read that follows. */
export class ProtectedInstantPages {
  private readonly checked = new Map<string, CheckedPage>();
  private readonly pending = new Map<string, Promise<void>>();
  private generation = 0;
  private readonly port: ProtectedInstantPort;

  constructor(port: ProtectedInstantPort) {
    this.port = port;
  }

  /** Checks the kept pages of the first listed conversations, early in the
   * startup and alongside the rest of it. */
  prepare(peers: readonly string[]): void {
    const due = peers
      .filter((peer) => !this.fresh(peer) && !this.pending.has(peer))
      .slice(0, earlyConversations);
    if (!due.length) return;
    void this.check(due).catch(() => {
      // An unchecked page is never shown early; the full read still runs.
    });
  }

  /** The kept rows still shown, for a conversation being opened, or null
   * when they could not be checked. */
  async page(peer: string): Promise<readonly ProtectedTextView[] | null> {
    if (!this.fresh(peer)) {
      try {
        await (this.pending.get(peer) ?? this.check([peer]));
      } catch {
        return null;
      }
    }
    return this.fresh(peer) ? this.checked.get(peer)!.items : null;
  }

  clear(): void {
    this.generation++;
    this.checked.clear();
    this.pending.clear();
  }

  private fresh(peer: string): boolean {
    const held = this.checked.get(peer);
    return !!held && Date.now() - held.at < checkedFor;
  }

  private check(peers: readonly string[]): Promise<void> {
    const work = this.checkPages(peers, this.generation).finally(() => {
      for (const peer of peers)
        if (this.pending.get(peer) === work) this.pending.delete(peer);
    });
    for (const peer of peers) this.pending.set(peer, work);
    return work;
  }

  private async checkPages(
    peers: readonly string[],
    generation: number,
  ): Promise<void> {
    const kept = await this.port.kept(peers);
    const rows = [...kept.values()].flatMap((items) =>
      items.map(({ id }) => id),
    );
    if (generation !== this.generation || !rows.length) return;
    // The check is as old as its question, not its answer.
    const at = Date.now();
    const present = await this.port.present(
      rows,
      AbortSignal.timeout(checkDeadline),
    );
    if (generation !== this.generation) return;
    for (const [peer, items] of kept) {
      this.checked.delete(peer);
      this.checked.set(peer, { items: shownRows(items, present), at });
    }
    while (this.checked.size > heldPages)
      this.checked.delete(this.checked.keys().next().value!);
  }
}

/** Rows the server still names; an edit or reaction goes with its message. */
function shownRows(
  items: readonly ProtectedTextView[],
  present: ReadonlySet<string>,
): ProtectedTextView[] {
  const kept = items.filter(({ id }) => present.has(id));
  const ids = new Set(kept.map(({ id }) => id));
  return kept.filter(({ relation }) => !relation || ids.has(relation.id));
}

/** Connects the checked pages to this device's copies and signer. */
export function accountProtectedInstant(input: {
  access: VaultAccess;
  pilot: PilotConversations | undefined;
  kept: (
    peers: readonly string[],
  ) => Promise<ReadonlyMap<string, readonly ProtectedTextView[]>>;
}): ProtectedInstantPages | undefined {
  const { access, pilot, kept } = input;
  if (!pilot) return;
  return new ProtectedInstantPages({
    kept,
    present: (rows, signal) =>
      withSigner(access, (authority) =>
        pilot.presentRows(authority, rows, signal),
      ),
  });
}
