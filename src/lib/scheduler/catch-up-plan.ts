// Pure planning for the opt-in startup catch-up (no DB imports, so tests and
// callers can load it without touching SQLite).
import { CronTime } from 'cron/dist/time.js'
import { DEFAULT_TIMEZONE, isValidTimezone } from '../cron/format'

/**
 * Settings KV key for the opt-in startup catch-up. Stored as 'true'/'false',
 * missing means off.
 */
export const RUN_MISSED_BACKUPS_SETTING_KEY = 'runMissedBackupsAfterStartup'

/**
 * A cron fire younger than this does not count as missed, so the catch-up
 * cannot race the regular scheduler tick for the same occurrence.
 */
export const MISSED_RUN_MARGIN_MS = 60_000

/** Let the app finish booting before the first catch-up run starts. */
export const CATCH_UP_START_DELAY_MS = 30_000

export type CatchUpConfig = {
  id: string
  name: string
  schedule: string
  createdAt: Date | string | number
  enabled?: boolean
  /** Linked copies run after their parent; they are never caught up. */
  copyOfConfigId?: string | null
}

export type LastBackupRun = {
  startTime: Date | string | number
  status: string
}

export type MissedRun = {
  id: string
  name: string
  /** First scheduled time that passed while the app was down. */
  missedFireTime: Date
}

function toDate(value: Date | string | number): Date {
  if (value instanceof Date) return value
  if (typeof value === 'number') {
    return new Date(value < 1e12 ? value * 1000 : value)
  }
  return new Date(value)
}

/**
 * First cron fire strictly after `ref` in `timeZone`. Null when the schedule or
 * the timezone is invalid (or the library cannot find an occurrence).
 */
export function getNextFireAfter(
  schedule: string,
  ref: Date,
  timeZone: string = DEFAULT_TIMEZONE
): Date | null {
  if (!isValidTimezone(timeZone)) return null
  if (!schedule?.trim()) return null

  try {
    const next = new CronTime(schedule, timeZone).getNextDateFrom(ref, timeZone)
    return next.toJSDate()
  } catch {
    return null
  }
}

/**
 * The first scheduled fire after `ref` when it already passed by more than the
 * safety margin; otherwise null.
 */
export function getMissedFireTime(
  schedule: string,
  ref: Date | string | number,
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE
): Date | null {
  const fire = getNextFireAfter(schedule, toDate(ref), timeZone)
  if (!fire) return null
  if (fire.getTime() >= now.getTime() - MISSED_RUN_MARGIN_MS) return null
  return fire
}

/** True when a scheduled fire passed after `ref` and older than the margin. */
export function isRunMissed(
  schedule: string,
  ref: Date | string | number,
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE
): boolean {
  return getMissedFireTime(schedule, ref, now, timeZone) !== null
}

/**
 * Decide which enabled configs missed a run while the app was down. `ref` is
 * the latest history start (any status) or the config's createdAt when it never
 * ran. Configs whose latest run is still `running` are skipped. Results are
 * ordered by missed fire time, oldest first.
 */
export function planMissedRuns(
  configs: readonly CatchUpConfig[],
  lastRunByConfig: Readonly<Record<string, LastBackupRun | null | undefined>>,
  now: Date,
  timeZone: string = DEFAULT_TIMEZONE
): MissedRun[] {
  const missed: MissedRun[] = []

  for (const config of configs) {
    if (config.enabled === false) continue
    // A copy has a placeholder schedule and no cron of its own: its work is
    // triggered by the parent, not replayed at startup.
    if (config.copyOfConfigId) continue

    const lastRun = lastRunByConfig[config.id]
    if (lastRun?.status === 'running') continue

    const ref = lastRun?.startTime ?? config.createdAt
    if (ref == null) continue

    const fire = getMissedFireTime(config.schedule, ref, now, timeZone)
    if (!fire) continue

    missed.push({ id: config.id, name: config.name, missedFireTime: fire })
  }

  return missed.sort(
    (a, b) => a.missedFireTime.getTime() - b.missedFireTime.getTime()
  )
}
