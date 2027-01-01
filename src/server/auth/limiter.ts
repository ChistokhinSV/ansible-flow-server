// Slows down guessing: after a few wrong passwords for a login, or many from one address, sign-in
// is refused for a while. Kept in memory: one server process, and a restart forgets it.

export interface LimiterOptions {
  /** How many failures are allowed within the window. */
  max: number;
  windowMs: number;
}

export class FailureLimiter {
  private readonly failures = new Map<string, number[]>();
  /** AFS-545: attempts being checked now, by key. */
  private readonly checking = new Map<string, number>();

  constructor(private readonly options: LimiterOptions) {}

  private recent(key: string, now: number): number[] {
    const kept = (this.failures.get(key) ?? []).filter((at) => now - at < this.options.windowMs);
    if (kept.length) this.failures.set(key, kept);
    else this.failures.delete(key);
    return kept;
  }

  /**
   * Seconds until `key` may try again; 0 when it may now. `lane`: whose checks it waits for
   * (AFS-584): those that wait for a slow directory must not hold up the quick ones. The failures
   * of all lanes count together.
   */
  retryAfter(key: string, now = Date.now(), lane = ''): number {
    const kept = this.recent(key, now);
    if (kept.length < this.options.max)
      // Those being checked may all fail: the next one waits for them, not for the whole window.
      return kept.length + (this.checking.get(lane + key) ?? 0) < this.options.max ? 0 : 1;
    return Math.ceil(((kept[0] as number) + this.options.windowMs - now) / 1000);
  }

  fail(key: string, now = Date.now()): void {
    this.failures.set(key, [...this.recent(key, now), now]);
    // A flood of made-up logins must not grow the map without end.
    if (this.failures.size > 10_000) for (const k of [...this.failures.keys()]) this.recent(k, now);
  }

  /**
   * AFS-545: an attempt whose check takes a while. It counts from now until the returned function
   * is called, so requests sent together cannot all pass the limit before the first has failed.
   */
  begin(name: string, lane = ''): () => void {
    const key = lane + name;
    this.checking.set(key, (this.checking.get(key) ?? 0) + 1);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      const left = (this.checking.get(key) ?? 1) - 1;
      if (left > 0) this.checking.set(key, left);
      else this.checking.delete(key);
    };
  }

  /** A success: the count for `key` starts again. */
  clear(key: string): void {
    this.failures.delete(key);
  }
}
