import { AccountError } from '../../shared/account/index.ts';
import { recoveryProofRequired } from '../../shared/openmls-pilot/index.ts';
import { ApiResponseError } from '../api-response/index.ts';

/** Another tab of this device may enter the code, so the answer is rechecked. */
const holdFor = 60_000;

/** A wallet alone cannot open protected messages on a new device. */
export class RecoveryCodeRequiredError extends AccountError {
  constructor() {
    super(403, 'Enter your recovery code to open your messages here.');
  }
}

/** Remembers that the server asked this device for the recovery code, so
 * ordinary reads and sends wait for the person instead of asking again. It
 * grants nothing: only the server's acceptance ends the requirement. */
export class RecoveryRequirement {
  private pending = false;
  private held: { key: string; until: number } | null = null;
  private readonly observers = new Set<(required: boolean) => void>();

  get required(): boolean {
    return this.pending;
  }
  observe(observer: (required: boolean) => void): void {
    this.observers.add(observer);
  }
  assertOpen(key: string): void {
    if (this.held?.key === key && Date.now() < this.held.until)
      throw new RecoveryCodeRequiredError();
  }
  /** Returns the error to report for a refused activation. */
  refused(key: string, error: unknown): unknown {
    if (
      !(error instanceof ApiResponseError) ||
      error.status !== 403 ||
      error.reason !== recoveryProofRequired
    )
      return error;
    this.held = { key, until: Date.now() + holdFor };
    this.change(true);
    return new RecoveryCodeRequiredError();
  }
  /** The code was entered; the next activation asks the server at once. */
  release(): void {
    this.held = null;
  }
  accepted(): void {
    this.held = null;
    this.change(false);
  }
  /** Another account or device starts without the previous answer. */
  clear(): void {
    this.held = null;
    this.pending = false;
  }
  private change(required: boolean): void {
    if (this.pending === required) return;
    this.pending = required;
    for (const observer of this.observers) observer(required);
  }
}
