import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { db } from '../db'
import { backupConfigs, backupHistory, settings } from '../db/schema'
import { getAppTimezone } from '../settings/timezone'
import {
  CATCH_UP_START_DELAY_MS,
  RUN_MISSED_BACKUPS_SETTING_KEY,
  planMissedRuns,
  type LastBackupRun,
} from './catch-up-plan'

export * from './catch-up-plan'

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
      where: and(
        eq(backupConfigs.enabled, true),
        isNull(backupConfigs.copyOfConfigId)
      ),
      with: configRelations,
    })
    if (configs.length === 0) return

    const lastRuns = await loadLastRuns(configs.map((config) => config.id))
    const plan = planMissedRuns(configs, lastRuns, new Date(), timeZone)
    if (plan.length === 0) return

    console.log(
      `Catch-up: queueing ${plan.length} missed backup(s) through the run queue: ${plan
        .map((item) => item.name)
        .join(', ')}`
    )

    const { enqueueScheduledRun } = await import('./run-queue-service')

    for (const item of plan) {
      // The config may have been deleted, disabled or edited while we waited.
      const current = await db.query.backupConfigs.findFirst({
        where: and(
          eq(backupConfigs.id, item.id),
          eq(backupConfigs.enabled, true),
          isNull(backupConfigs.copyOfConfigId)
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
        // Queued without jitter. The queue runs at most maxConcurrentRuns at
        // once; the per-config start lock makes a cron tick that fires
        // meanwhile skip instead of starting a second run.
        await enqueueScheduledRun(current, 'catch-up')
      } catch (error) {
        console.error(
          `Catch-up: backup "${current.name}" could not be queued:`,
          error
        )
      }
    }
  } catch (error) {
    console.error('Catch-up: could not run missed backups:', error)
  }
}
