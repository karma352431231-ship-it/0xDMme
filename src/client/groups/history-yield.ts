import type { AttachmentApi } from '../attachments/index.ts';
import {
  WorkInterruption,
  expectedInterruption,
  workInterruption,
} from '../synchronization-work/index.ts';

/** A live history read can release its turn once for an outgoing draft.
 * A resumed read must be able to confirm and present its window. */
export class GroupHistoryYield {
  private readonly shouldYield: () => boolean;
  private interruption: WorkInterruption | null = null;

  constructor(shouldYield: () => boolean) {
    this.shouldYield = shouldYield;
  }

  checkpoint(): void {
    if (this.interruption || !this.shouldYield()) return;
    this.interruption = new WorkInterruption('scheduler');
    throw this.interruption;
  }

  requests(api: AttachmentApi): AttachmentApi {
    return async (operation, payload) => {
      this.checkpoint();
      return api(operation, payload);
    };
  }

  interrupted(error: unknown): boolean {
    return (
      this.interruption !== null &&
      expectedInterruption(error) &&
      workInterruption(error) === this.interruption
    );
  }
}
