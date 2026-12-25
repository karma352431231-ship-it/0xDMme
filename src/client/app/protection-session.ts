import type { AccountSession } from '../../shared/account/index.ts';

const retryMilliseconds = 500;

interface ProtectionPage {
  /** This build carries the protection library. */
  included: boolean;
  /** The formats this page started with. */
  active: boolean;
  remember: (active: boolean) => boolean;
  /** Work that a restart would interrupt, or null. */
  blocked: () => string | null;
  restart: () => void;
  outdated: (needed: boolean) => void;
}

/** Follows the server's answer about protected messages for the open account.
 * The page restarts once when its formats differ, as soon as sign-in and any
 * other open work end; a build without the library asks for an update. */
export class ProtectionSession {
  private readonly page: ProtectionPage;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(page: ProtectionPage) {
    this.page = page;
  }

  setSession(session: AccountSession | null): void {
    this.close();
    const expected = session?.protectedMessages === true;
    this.page.outdated(expected && !this.page.included);
    if (!session || !this.page.included || expected === this.page.active)
      return;
    if (this.page.remember(expected)) this.restartWhenIdle();
  }

  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private restartWhenIdle(): void {
    this.timer = setTimeout(() => {
      if (this.page.blocked()) this.restartWhenIdle();
      else this.page.restart();
    }, retryMilliseconds);
  }
}
