import { AccountError } from '../../shared/account/index.ts';
import { translatedError } from '../../shared/i18n/index.ts';

interface RefusedSendPorts {
  /** Own messages still kept in this device's outbox. */
  pending: () => Promise<readonly unknown[]>;
  /** Queues that stopped after a refusal and continue only when asked. */
  queues: readonly { retry(): void }[];
  groups: { retryRefused(): void };
  failed: (error: unknown) => void;
}

/** A message is refused while a device of its recipient cannot receive it yet.
 * The server announces when that ends; the kept messages then go at once
 * instead of waiting for the next periodic attempt. */
export class RefusedSends {
  private readonly ports: RefusedSendPorts;
  constructor(ports: RefusedSendPorts) {
    this.ports = ports;
  }
  /** One attempt per announcement, and none when nothing is waiting. */
  recipientsChanged(): void {
    this.ports.groups.retryRefused();
    void this.ports
      .pending()
      .then((items) => {
        if (items.length) this.retry();
      })
      .catch(this.ports.failed);
  }
  retry(): void {
    for (const queue of this.ports.queues) queue.retry();
  }
}

/** The server's answer to messages it refused; a lost connection has none. */
export function refusalReason(error: unknown): string | null {
  return error instanceof AccountError && error.status === 409
    ? translatedError(error.message)
    : null;
}
