/**
 * A `running` row older than this is treated as abandoned, but only when no run
 * with that id is alive (see `RunLiveness`): a first upload can take days, and
 * a second run next to it would let chunk GC delete its packs. Startup already
 * fails the rows of a dead process, so age only covers a run that ended without
 * being able to write its final status.
 */
export const DEFAULT_STALE_RUNNING_MS = 6 * 60 * 60 * 1000;

export type RunningHistoryLike = {
  id: string;
  status: string;
  startTime: Date | string | number;
};

/** Is the run with this history id executing right now? */
export type RunLiveness = (historyId: string) => boolean;

function toMillis(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') {
    // unix seconds vs ms
    return value < 1e12 ? value * 1000 : value;
  }
  return new Date(value).getTime();
}

/**
 * Pick history ids stuck in `running` longer than maxAgeMs. A live run is never
 * stale, whatever its age.
 */
export function selectStaleRunningIds(
  entries: readonly RunningHistoryLike[],
  now: Date = new Date(),
  maxAgeMs: number = DEFAULT_STALE_RUNNING_MS,
  isLive: RunLiveness = () => false
): string[] {
  const cutoff = now.getTime() - maxAgeMs;
  return entries
    .filter((entry) => entry.status === 'running' && toMillis(entry.startTime) < cutoff && !isLive(entry.id))
    .map((entry) => entry.id);
}

export function staleRunningErrorMessage(startedAt: Date | string | number): string {
  const started = new Date(toMillis(startedAt)).toISOString();
  return `Marked failed: backup was still running since ${started} after process restart or timeout`;
}
