import os from 'node:os';
import { AccountError } from '../../shared/account/index.ts';
import { reserveOperationMemory } from '../memory-admission/index.ts';

interface Job {
  key: string;
  photo: boolean;
  signal: AbortSignal;
  work: () => Promise<string>;
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
  release: () => void;
  abort: () => void;
}

/** Owned FIFO work, with independent media scopes sharing available worker slots. */
export class MediaExecutionQueue {
  private readonly pending = new Set<Job>();
  private readonly active = new Set<string>();
  private activeOther = 0;
  private readonly capacity = Math.max(
    1,
    Math.min(
      Math.floor(os.availableParallelism() / 4),
      Math.floor(
        Math.min(os.totalmem(), process.constrainedMemory() || Infinity) /
          8_589_934_592,
      ),
    ),
  );

  get protectsPhotos(): boolean {
    return this.capacity > 1;
  }

  run(input: {
    key: string;
    photo: boolean;
    signal: AbortSignal;
    work: () => Promise<string>;
  }): Promise<string> {
    input.signal.throwIfAborted();
    // Bound command/callback state while waiting. Payloads stay in owned files.
    const release = reserveOperationMemory(65_536);
    if (!release)
      return Promise.reject(
        new AccountError(
          503,
          'Processor unavailable or interrupted. Resume the upload.',
        ),
      );
    return new Promise<string>((resolve, reject) => {
      const job: Job = {
        ...input,
        resolve,
        reject,
        release,
        abort: () => this.cancel(job),
      };
      input.signal.addEventListener('abort', job.abort, { once: true });
      this.pending.add(job);
      this.drain();
    });
  }

  private cancel(job: Job): void {
    if (!this.pending.delete(job)) return;
    job.signal.removeEventListener('abort', job.abort);
    job.release();
    job.reject(job.signal.reason);
    this.drain();
  }

  private drain(): void {
    while (this.active.size < this.capacity) {
      const job = this.nextReady();
      if (!job) return;
      this.pending.delete(job);
      job.signal.removeEventListener('abort', job.abort);
      this.active.add(job.key);
      if (!job.photo) this.activeOther++;
      void this.execute(job);
    }
  }

  private nextReady(): Job | undefined {
    const otherCapacity = Math.max(1, this.capacity - 1);
    for (const job of this.pending) {
      if (this.active.has(job.key)) continue;
      if (job.photo || this.activeOther < otherCapacity) return job;
    }
    return undefined;
  }

  private async execute(job: Job): Promise<void> {
    try {
      job.signal.throwIfAborted();
      job.resolve(await job.work());
    } catch (error: unknown) {
      job.reject(error);
    } finally {
      this.active.delete(job.key);
      if (!job.photo) this.activeOther--;
      job.release();
      this.drain();
    }
  }
}
