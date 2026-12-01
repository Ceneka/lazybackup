/** Longest wait between sync passes after repeated failures. */
export const SYNC_BACKOFF_CAP_MS = 30 * 60_000;

/**
 * Delay before the next pass: base × 2^failures, capped. Zero failures keeps the
 * normal interval. Mirrors src/lib/peer/sync-backoff.ts on the host (bro is a
 * separate package, so the formula is duplicated on purpose).
 */
export function syncDelayMs(baseMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return baseMs;
  const exponent = Math.min(consecutiveFailures, 30);
  return Math.min(SYNC_BACKOFF_CAP_MS, baseMs * 2 ** exponent);
}
