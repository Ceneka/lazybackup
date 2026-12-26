// CronTime only — CronJob pulls child_process and is not safe in client components.
import { CronTime } from 'cron/dist/time.js'
import {
  DEFAULT_TIMEZONE,
  formatCronExpression,
  formatInTimezone,
  isValidTimezone,
  type UpcomingBackup,
} from './format'

export type { UpcomingBackup }

/** Next fire time for a cron expression in the given IANA timezone. */
export function getNextCronDate(schedule: string, timeZone: string = DEFAULT_TIMEZONE): Date | null {
  if (!isValidTimezone(timeZone)) return null

  try {
    return new CronTime(schedule, timeZone).sendAt().toJSDate()
  } catch {
    return null
  }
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

const MINUTE_MS = 60_000
/** Longest look-back for the previous fire (covers `0 0 29 2 *`). */
const MAX_LOOKBACK_MS = 9 * 366 * 24 * 60 * MINUTE_MS

/**
 * The two fires around `ref`: the last one at or before it and the first one
 * after it. Null when the schedule is invalid or never fired before `ref`.
 */
export function getFiresAround(
  schedule: string,
  ref: Date,
  timeZone: string = DEFAULT_TIMEZONE
): { previous: Date; next: Date } | null {
  const refMs = ref.getTime()
  const next = getNextFireAfter(schedule, ref, timeZone)
  if (!next) return null

  // The library only looks forward: widen the look-back until a fire lands at
  // or before `ref`, then walk to the last one.
  for (let back = MINUTE_MS; ; back *= 2) {
    const step = Math.min(back, MAX_LOOKBACK_MS)
    let fire = getNextFireAfter(schedule, new Date(refMs - step), timeZone)
    if (fire && fire.getTime() <= refMs) {
      for (;;) {
        const after = getNextFireAfter(schedule, fire, timeZone)
        if (!after || after.getTime() > refMs || after <= fire) break
        fire = after
      }
      return { previous: fire, next }
    }
    if (step === MAX_LOOKBACK_MS) return null
  }
}

export function buildUpcomingEntry(
  config: { id: string; name: string; schedule: string; server?: { name?: string } | null },
  timeZone: string
): UpcomingBackup {
  const next = getNextCronDate(config.schedule, timeZone)
  return {
    id: config.id,
    name: config.name,
    schedule: config.schedule,
    scheduleLabel: formatCronExpression(config.schedule),
    nextRun: next?.toISOString() ?? null,
    nextRunFormatted: next ? formatInTimezone(next, timeZone) : null,
    timezone: timeZone,
    serverName: config.server?.name ?? null,
  }
}
