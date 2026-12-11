import { CronTime } from 'cron/dist/time.js'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { DEFAULT_TIMEZONE, isValidTimezone } from '../cron/format'
import { db } from '../db'
import { backupConfigs, backupHistory, settings } from '../db/schema'
import { getAppTimezone } from '../settings/timezone'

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

/** Read the opt-in setting; missing/invalid values mean off. */
export async function isRunMissedBackupsEnabled(): Promise<boolean> {
  try {
    const row = await db.query.settings.findFirst({
      where: eq(settings.key, RUN_MISSED_BACKUPS_SETTING_KEY),
    })
    const value = row?.value?.trim().toLowerCase()
    return value === 'true' || value === '1'
  } catch (error) {
    console.error('Catch-up: could not read the missed-backup setting:', error)
    return false
  }
}

const configRelations = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const

/** Latest history start (any status) per config. */
async function loadLastRuns(
  configIds: string[]
): Promise<Record<string, LastBackupRun>> {
  if (configIds.length === 0) return {}

  const rows = await db
    .select({
      configId: backupHistory.configId,
      startTime: backupHistory.startTime,
      status: backupHistory.status,
    })
    .from(backupHistory)
    .where(
      and(
        inArray(backupHistory.configId, configIds),
        sql`${backupHistory.startTime} = (select max(h2.start_time) from backup_history h2 where h2.config_id = ${backupHistory.configId})`
      )
    )

  const latest: Record<string, LastBackupRun> = {}
  for (const row of rows) {
    latest[row.configId] = { startTime: row.startTime, status: row.status }
  }
  return latest
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

let catchUpStarted = false

/**
 * Opt-in startup catch-up: run every enabled backup that missed a scheduled
 * time while the app was down, strictly one at a time. Fire-and-forget from
 * startup; never throws.
 */
export async function runMissedBackups(
  options: { delayMs?: number } = {}
): Promise<void> {
  if (catchUpStarted) return
  catchUpStarted = true

  if (!(await isRunMissedBackupsEnabled())) return

  await delay(options.delayMs ?? CATCH_UP_START_DELAY_MS)

  try {
    const timeZone = await getAppTimezone()
    const configs = await db.query.backupConfigs.findMany({
      where: eq(backupConfigs.enabled, true),
      with: configRelations,
    })
    if (configs.length === 0) return

    const lastRuns = await loadLastRuns(configs.map((config) => config.id))
    const plan = planMissedRuns(configs, lastRuns, new Date(), timeZone)
    if (plan.length === 0) return

    console.log(
      `Catch-up: ${plan.length} missed backup(s), running one at a time: ${plan
        .map((item) => item.name)
        .join(', ')}`
    )

    const { runBackup } = await import('./index')

    for (const item of plan) {
      // The config may have been deleted, disabled or edited while we waited.
      const current = await db.query.backupConfigs.findFirst({
        where: and(
          eq(backupConfigs.id, item.id),
          eq(backupConfigs.enabled, true)
        ),
        with: configRelations,
      })
      if (!current) continue

      // Re-check: a regular cron tick (or a manual run) may have covered it
      // while earlier catch-up runs were in progress.
      const stillMissed = planMissedRuns(
        [current],
        await loadLastRuns([current.id]),
        new Date(),
        timeZone
      )
      if (stillMissed.length === 0) {
        console.log(`Catch-up: "${current.name}" already ran, skipping`)
        continue
      }

      try {
        // runBackup awaits the full run and honours the per-config start lock,
        // so a regular cron tick that fires meanwhile simply skips.
        await runBackup(current)
      } catch (error) {
        console.error(
          `Catch-up: backup "${current.name}" failed to start:`,
          error
        )
      }
    }
  } catch (error) {
    console.error('Catch-up: could not run missed backups:', error)
  }
}
