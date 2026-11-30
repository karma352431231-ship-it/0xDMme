/** Bound bodies and SQL waiters independently of the primary HTTP service. */
export class CommunityUploadCapacity {
  private readonly pending = new Set<Promise<void>>();

  admit(run: () => Promise<void>): Promise<void> | null {
    if (this.pending.size >= 16) return null;
    const work = Promise.resolve()
      .then(run)
      .finally(() => {
        this.pending.delete(work);
      });
    this.pending.add(work);
    return work;
  }

  async settled(): Promise<void> {
    await Promise.allSettled(this.pending);
  }
}
