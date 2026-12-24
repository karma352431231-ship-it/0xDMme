import { ApiResponseError } from '../api-response/index.ts';
import { networkOnlineEvent } from '../connectivity/index.ts';

const delays = [2_000, 5_000, 10_000, 30_000];

/** The server never said whether this device is signed in. */
export function sessionUnanswered(error: unknown): boolean {
  return (
    error instanceof ApiResponseError &&
    (error.status === 0 || error.status === 429 || error.status >= 500)
  );
}

/**
 * Owns the wait after the app opened without reaching the server. The normal
 * restore runs again when the network returns, when the page is shown and at
 * growing intervals, until the server answers. A hidden page asks nothing.
 */
export class SessionRestoreRetry {
  private active: AbortController | null = null;
  private timer: number | undefined;
  private attempt = 0;
  private readonly options: {
    /** False while an account operation owns the screen. */
    ready: () => boolean;
    restore: () => void;
  };
  constructor(options: SessionRestoreRetry['options']) {
    this.options = options;
  }
  get waiting(): boolean {
    return this.active !== null;
  }
  start(): void {
    if (this.active) return;
    this.active = new AbortController();
    this.attempt = 0;
    const listen = { signal: this.active.signal };
    const now = () => {
      this.retry();
    };
    window.addEventListener(networkOnlineEvent, now, listen);
    window.addEventListener('pageshow', now, listen);
    document.addEventListener('visibilitychange', now, listen);
    this.schedule();
  }
  stop(): void {
    window.clearTimeout(this.timer);
    this.active?.abort();
    this.active = null;
  }
  private schedule(): void {
    window.clearTimeout(this.timer);
    const delay = delays[Math.min(this.attempt++, delays.length - 1)]!;
    this.timer = window.setTimeout(() => {
      this.retry();
    }, delay);
  }
  private retry(): void {
    // Showing the page again retries at once, so a hidden page needs no timer.
    if (!this.active || document.visibilityState === 'hidden') return;
    // Scheduled first: an attempt that settles nothing still has a successor.
    this.schedule();
    if (this.options.ready()) this.options.restore();
  }
}
