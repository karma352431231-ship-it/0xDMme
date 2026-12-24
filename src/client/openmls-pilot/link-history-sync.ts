import { AccountError } from '../../shared/account/index.ts';
import type { AccountSession } from '../../shared/account/index.ts';
import type { VaultAccess } from '../vault-authority/index.ts';
import { networkAvailable } from '../connectivity/index.ts';
import type { PilotLinkHistory } from './link-history.ts';

/** Owns the QR-history transfer lifetime independently of chat navigation. */
export class LinkedHistorySynchronization {
  private readonly access: VaultAccess;
  private readonly history: PilotLinkHistory;
  private lifecycle = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private session: AccountSession | null = null;
  constructor(access: VaultAccess, history: PilotLinkHistory) {
    this.access = access;
    this.history = history;
  }
  setSession(session: AccountSession | null): void {
    if (sameSession(session, this.session)) return;
    clearTimeout(this.timer);
    this.lifecycle.abort();
    this.lifecycle = new AbortController();
    this.history.clear();
    this.session = session;
    if (session) this.schedule(this.lifecycle.signal, 0);
  }
  private schedule(signal: AbortSignal, delay: number): void {
    this.timer = setTimeout(() => {
      void this.tick(signal);
    }, delay);
  }
  private async tick(signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.session) return;
    try {
      if (networkAvailable())
        await this.access.withVault(false, (authority) =>
          this.history.sync(
            authority,
            AbortSignal.any([signal, AbortSignal.timeout(45000)]),
          ),
        );
    } catch (error: unknown) {
      if (
        !signal.aborted &&
        !(
          error instanceof AccountError &&
          [403, 404, 409, 413, 423].includes(error.status)
        )
      )
        console.warn('Linked protected history transfer will resume.');
    } finally {
      if (!signal.aborted && this.session) this.schedule(signal, 10000);
    }
  }
}

function sameSession(
  a: AccountSession | null,
  b: AccountSession | null,
): boolean {
  if (!a || !b) return a === b;
  return (
    a.accountId === b.accountId &&
    a.deviceId === b.deviceId &&
    a.csrf === b.csrf
  );
}
