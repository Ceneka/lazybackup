/** Longest wait between mailbox sync passes for one peer. */
export const PEER_SYNC_BACKOFF_CAP_MS = 30 * 60_000;

/**
 * Delay before the next pass for a peer: base × 2^failures, capped. Zero
 * failures keeps the normal interval. Mirrors bro/src/backoff.ts (the LazyBro
 * agent is a separate package, so the formula is duplicated on purpose).
 */
export function syncBackoffDelayMs(baseMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return baseMs;
  const exponent = Math.min(consecutiveFailures, 30);
  return Math.min(PEER_SYNC_BACKOFF_CAP_MS, baseMs * 2 ** exponent);
}

/** Per-key consecutive-failure tracker for the sync worker (in memory, per process). */
export class SyncBackoff {
  private readonly state = new Map<string, { failures: number; nextAt: number }>();

  constructor(private readonly baseMs: number) {}

  isDue(key: string, now: number = Date.now()): boolean {
    const entry = this.state.get(key);
    return !entry || entry.nextAt <= now;
  }

  failures(key: string): number {
    return this.state.get(key)?.failures ?? 0;
  }

  /** Record one pass outcome. A success clears the backoff for the key. */
  record(key: string, failed: boolean, now: number = Date.now()): void {
    if (!failed) {
      this.state.delete(key);
      return;
    }
    const failures = this.failures(key) + 1;
    this.state.set(key, {
      failures,
      nextAt: now + syncBackoffDelayMs(this.baseMs, failures),
    });
  }

  reset(key: string): void {
    this.state.delete(key);
  }
}
