import { AccountError } from '../../shared/account/index.ts';

/** Contacts the server stopped accepting for this account in this session.
 * Only the server's answers change it: a complete approved list, or the result
 * of reading the contact's current devices. It never says why a contact left. */
export class ContactAvailability {
  private readonly gone = new Set<string>();
  private readonly changed: () => void;
  constructor(changed: () => void) {
    this.changed = changed;
  }
  unavailable(peer: string): boolean {
    return this.gone.has(peer);
  }
  /** An incomplete list proves who is approved, never who is not. */
  listed(list: {
    known: readonly string[];
    approved: readonly string[];
    complete: boolean;
  }): void {
    const approved = new Set(list.approved);
    for (const peer of approved) this.gone.delete(peer);
    if (!list.complete) return;
    for (const peer of list.known) if (!approved.has(peer)) this.gone.add(peer);
  }
  /** Observes one read of the contact's current devices without altering it. */
  async read<T>(peer: string, work: () => Promise<T>): Promise<T> {
    try {
      const value = await work();
      if (this.gone.delete(peer)) this.changed();
      return value;
    } catch (error: unknown) {
      if (
        error instanceof AccountError &&
        error.status === 404 &&
        !this.gone.has(peer)
      ) {
        this.gone.add(peer);
        this.changed();
      }
      throw error;
    }
  }
  clear(): void {
    this.gone.clear();
  }
}
