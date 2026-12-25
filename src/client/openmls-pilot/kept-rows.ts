/** The kept copy is behind this device's thread checkpoint, so its rows cannot
 * stand in for the ones that must still advance it; read the whole page. */
export class ProtectedCopyBehind extends Error {
  constructor() {
    super('The kept protected page is behind this device.');
    this.name = 'ProtectedCopyBehind';
  }
}

interface KeptRow {
  id: string;
  sequence: number;
  received: boolean;
}

/** The ids the server may answer without copies: rows this device already
 * opened, at most one page with its later changes. */
export function knownRowIds(kept: readonly KeptRow[]): string[] {
  return [...new Set(kept.map(({ id }) => id))].slice(0, 16 * 6);
}

/** Stands a row the server answered without its copy in for the view this
 * device opened earlier. Rows never change once accepted, so the same id at
 * the same place is the same message; only its delivery mark moves. */
export function keptView<T extends KeptRow>(
  entry: Record<string, unknown>,
  kept: ReadonlyMap<string, T>,
  checkpoint: { pending: unknown; receivedThrough: string },
): T {
  const id = entry['id'];
  const sequence = entry['sequence'];
  const view = typeof id === 'string' ? kept.get(id) : undefined;
  if (
    !view ||
    typeof sequence !== 'string' ||
    !/^\d{1,19}$/u.test(sequence) ||
    String(view.sequence) !== sequence
  )
    throw new Error('The protected page names a row this device never kept.');
  if (
    !checkpoint.pending &&
    BigInt(sequence) > BigInt(checkpoint.receivedThrough)
  )
    throw new ProtectedCopyBehind();
  return { ...view, received: entry['recipient_received'] === true };
}
