/**
 * Outcome of the last runs of a backup, for the history strip in the list.
 * Client-safe: no Node-only imports.
 */

export const RECENT_RUNS_LIMIT = 30

export type RecentRunOutcome =
  | 'success'
  /** Stored, but the log holds something to look at. */
  | 'warning'
  | 'failed'
  /** Stored, but a check found damaged data. */
  | 'damaged'
  /** Failed, and a later automatic retry worked. */
  | 'recovered'
  /** Stopped by the operator. */
  | 'cancelled'
  | 'running'
  /** Bro Space: finished here, the friend has not received it yet. */
  | 'waiting'

export type RecentRun = {
  id: string
  outcome: RecentRunOutcome
  startTime: string
}

/** Same text as RUN_CANCELLED_BY_USER_MESSAGE (run-control.ts is server-only). */
const CANCELLED_BY_USER = 'Cancelled by user'

export function recentRunOutcome(row: {
  status: 'running' | 'success' | 'failed'
  errorMessage?: string | null
  retryState?: string | null
  mailboxPending?: boolean | null
  damaged?: boolean | null
  hasWarnings?: boolean | null
}): RecentRunOutcome {
  if (row.status === 'running') return 'running'
  if (row.status === 'success') {
    if (row.damaged) return 'damaged'
    if (row.mailboxPending) return 'waiting'
    return row.hasWarnings ? 'warning' : 'success'
  }
  if (row.retryState === 'recovered') return 'recovered'
  // A run stopped by its time limit ("Cancelled: run exceeded…") is a failure.
  return row.errorMessage?.startsWith(CANCELLED_BY_USER) ? 'cancelled' : 'failed'
}

export const RECENT_RUN_LABEL: Record<RecentRunOutcome, string> = {
  success: 'Success',
  warning: 'Success with warnings',
  failed: 'Failed',
  damaged: 'Stored data is damaged',
  recovered: 'Failed, then a retry worked',
  cancelled: 'Cancelled',
  running: 'Running',
  waiting: 'Waiting for your friend’s app',
}

/** Text alternative for the strip: "Last 30 runs: 28 success, 2 failed". */
export function describeRecentRuns(runs: readonly RecentRun[]): string {
  if (runs.length === 0) return 'No runs yet'
  const counts = new Map<RecentRunOutcome, number>()
  for (const run of runs) counts.set(run.outcome, (counts.get(run.outcome) ?? 0) + 1)
  const parts = (Object.keys(RECENT_RUN_LABEL) as RecentRunOutcome[])
    .filter((outcome) => counts.has(outcome))
    .map((outcome) => `${counts.get(outcome)} ${RECENT_RUN_LABEL[outcome].toLowerCase()}`)
  return `Last ${runs.length} ${runs.length === 1 ? 'run' : 'runs'}: ${parts.join('; ')}`
}
