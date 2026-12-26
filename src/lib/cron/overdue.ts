import { DEFAULT_TIMEZONE } from './format'
import { getFiresAround } from './next'

const HOUR_MS = 60 * 60 * 1000

/** Slack after an expected run: queue waits, retries and the run itself. */
export const OVERDUE_GRACE_MS = 2 * HOUR_MS

/** A run is never reported as stuck before this, however short its schedule. */
export const LONG_RUNNING_MIN_MS = 24 * HOUR_MS

/**
 * When the run after `ref` should be done: `ref` plus the real gap between the
 * fires around it, plus the grace. A weekday schedule therefore has a 72 h gap
 * after Friday's run, and a backup that usually waits in the queue and ends at
 * 09:00 is not late at 04:00. Null for a schedule that cannot be evaluated.
 */
export function expectedRunDeadline(
  schedule: string,
  ref: Date,
  timeZone: string = DEFAULT_TIMEZONE
): Date | null {
  const fires = getFiresAround(schedule, ref, timeZone)
  if (!fires) return null
  const gap = fires.next.getTime() - fires.previous.getTime()
  return new Date(ref.getTime() + gap + OVERDUE_GRACE_MS)
}

type OverdueConfig = {
  enabled: boolean
  schedule: string
  createdAt?: Date | null
  /** Linked copies run after their parent and have no schedule of their own. */
  copyOfConfigId?: string | null
}

export type OverdueRuns = {
  /** Newest run of any status. */
  latestRun: {
    status: string
    startTime?: Date | string | null
    endTime: Date | string | null
  } | null
  /** End of the newest successful run; null when none ever succeeded. */
  lastSuccessEndedAt: Date | string | null
}

/**
 * True when the current run has been going for longer than its schedule's gap
 * plus the grace, and at least 24 h: probably hung. It is only reported, never
 * stopped, because a first upload can legitimately take days.
 */
export function isRunStuck(
  config: OverdueConfig,
  latestRun: OverdueRuns['latestRun'],
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE
): boolean {
  if (!config.enabled || config.copyOfConfigId) return false
  if (latestRun?.status !== 'running' || !latestRun.startTime) return false
  const started = new Date(latestRun.startTime)
  const deadline = expectedRunDeadline(config.schedule, started, timeZone)
  if (!deadline) return false
  return (
    now.getTime() >
    Math.max(deadline.getTime(), started.getTime() + LONG_RUNNING_MIN_MS)
  )
}

/**
 * Overdue rule shared by the badge, Status, `GET /api/metrics` and the overdue
 * alert: no *successful* run since the schedule expected one. Failed and
 * interrupted runs do not count as a backup. A run in progress is not overdue
 * unless it looks hung (`isRunStuck`).
 */
export function isBackupOverdue(
  config: OverdueConfig,
  runs: OverdueRuns,
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE
): boolean {
  if (!config.enabled || config.copyOfConfigId) return false
  if (runs.latestRun?.status === 'running') {
    return isRunStuck(config, runs.latestRun, now, timeZone)
  }
  return isScheduleOverdue(
    config.schedule,
    runs.lastSuccessEndedAt ? new Date(runs.lastSuccessEndedAt) : null,
    now,
    timeZone,
    config.createdAt
  )
}

/**
 * True when the run expected after `lastEndedAt` (or createdAt if there is
 * none) is late. Invalid schedules never count as overdue.
 */
export function isScheduleOverdue(
  schedule: string,
  lastEndedAt: Date | null,
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE,
  createdAt?: Date | null
): boolean {
  const last = lastEndedAt ?? createdAt ?? null
  if (!last) return false
  const deadline = expectedRunDeadline(schedule, last, timeZone)
  return deadline != null && now.getTime() > deadline.getTime()
}
