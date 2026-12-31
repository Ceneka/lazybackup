import { APP_VERSION } from '@/lib/app-version'
import { peekBackupStorageStats } from '@/lib/backup/storage-stats'
import { storageDiskSpace } from '@/lib/maintenance/disk-space'
import { isBackupOverdue } from '@/lib/cron/overdue'
import { db } from '@/lib/db'
import { backupConfigs, backupHistory, restoreRuns, verifyRuns } from '@/lib/db/schema'
import { getQueuedRunCount } from '@/lib/scheduler/run-queue-service'
import { getAppTimezone } from '@/lib/settings/timezone'
import { peekAppUpdateInfo } from '@/lib/version/check-update'
import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm'
import type { BackupMetricsInput, MetricsSnapshot } from './prometheus'

type HistoryRow = {
  configId: string
  status: 'running' | 'success' | 'failed'
  startTime: Date
  endTime: Date | null
  totalSize: number | null
  hasWarnings: boolean | null
}

function latestByStart(rows: readonly HistoryRow[]): HistoryRow | null {
  let latest: HistoryRow | null = null
  for (const row of rows) {
    if (!latest || row.startTime.getTime() > latest.startTime.getTime()) {
      latest = row
    }
  }
  return latest
}

function secondsBetween(start: Date, end: Date | null): number | null {
  if (!end) return null
  const ms = end.getTime() - start.getTime()
  if (!Number.isFinite(ms) || ms < 0) return null
  return Number((ms / 1000).toFixed(3))
}

/**
 * Gather the plain snapshot rendered by `renderPrometheusMetrics`.
 *
 * Deliberately cheap: three SQLite reads for all backups (configs, latest
 * per-status history row, grouped run counts) and a cached-only storage read.
 * Update/security gauges come from the cached check too — nothing here
 * triggers a disk walk, SSH probe or GitHub fetch, so a 15 s scrape interval
 * stays harmless.
 */
export async function gatherMetrics(): Promise<MetricsSnapshot> {
  const [
    configs,
    rankedRows,
    runCounts,
    lastRestoreRows,
    timeZone,
    latestVerifyStatuses,
    lastVerifyOk,
    latestRestoreTestOkRows,
  ] = await Promise.all([
    db
      .select({
        id: backupConfigs.id,
        name: backupConfigs.name,
        enabled: backupConfigs.enabled,
        schedule: backupConfigs.schedule,
        createdAt: backupConfigs.createdAt,
        copyOfConfigId: backupConfigs.copyOfConfigId,
      })
      .from(backupConfigs)
      .orderBy(asc(backupConfigs.name), asc(backupConfigs.id)),
    // Latest row per config+status: at most three rows per backup.
    (async () => {
      const ranked = db.$with('metrics_history').as(
        db
          .select({
            configId: backupHistory.configId,
            status: backupHistory.status,
            startTime: backupHistory.startTime,
            endTime: backupHistory.endTime,
            totalSize: backupHistory.totalSize,
            hasWarnings: backupHistory.hasWarnings,
            rank: sql<number>`row_number() over (
              partition by ${backupHistory.configId}, ${backupHistory.status}
              order by ${backupHistory.startTime} desc
            )`.as('rank'),
          })
          .from(backupHistory)
      )
      return db
        .with(ranked)
        .select({
          configId: ranked.configId,
          status: ranked.status,
          startTime: ranked.startTime,
          endTime: ranked.endTime,
          totalSize: ranked.totalSize,
          hasWarnings: ranked.hasWarnings,
        })
        .from(ranked)
        .where(eq(ranked.rank, 1))
    })(),
    db
      .select({
        configId: backupHistory.configId,
        status: backupHistory.status,
        total: count(),
      })
      .from(backupHistory)
      .where(inArray(backupHistory.status, ['success', 'failed']))
      .groupBy(backupHistory.configId, backupHistory.status),
    // Global "restores actually work" timestamp for alerting on untested backups.
    db
      .select({ startTime: restoreRuns.startTime })
      .from(restoreRuns)
      .where(eq(restoreRuns.status, 'success'))
      .orderBy(desc(restoreRuns.startTime))
      .limit(1),
    getAppTimezone(),
    // Latest finished verification per config: count configs with problems.
    (async () => {
      const ranked = db.$with('metrics_verify').as(
        db
          .select({
            configId: verifyRuns.configId,
            status: verifyRuns.status,
            rank: sql<number>`row_number() over (
              partition by ${verifyRuns.configId}
              order by ${verifyRuns.startTime} desc, rowid desc
            )`.as('rank'),
          })
          .from(verifyRuns)
          .where(
            and(
              eq(verifyRuns.kind, 'verify'),
              inArray(verifyRuns.status, ['ok', 'problems'])
            )
          )
      )
      return db
        .with(ranked)
        .select({ configId: ranked.configId, status: ranked.status })
        .from(ranked)
        .where(eq(ranked.rank, 1))
    })(),
    // Global most recent successful verification timestamp.
    db
      .select({ startTime: verifyRuns.startTime, endTime: verifyRuns.endTime })
      .from(verifyRuns)
      .where(and(eq(verifyRuns.kind, 'verify'), eq(verifyRuns.status, 'ok')))
      .orderBy(desc(verifyRuns.startTime), desc(sql`rowid`))
      .limit(1),
    // Most recent successful restore test per config.
    (async () => {
      const ranked = db.$with('metrics_restore_test').as(
        db
          .select({
            configId: verifyRuns.configId,
            startTime: verifyRuns.startTime,
            rank: sql<number>`row_number() over (
              partition by ${verifyRuns.configId}
              order by ${verifyRuns.startTime} desc, rowid desc
            )`.as('rank'),
          })
          .from(verifyRuns)
          .where(
            and(
              eq(verifyRuns.kind, 'restore_test'),
              eq(verifyRuns.status, 'ok')
            )
          )
      )
      return db
        .with(ranked)
        .select({ configId: ranked.configId, startTime: ranked.startTime })
        .from(ranked)
        .where(eq(ranked.rank, 1))
    })(),
  ])
  const restoreTestOkByConfig = new Map(
    latestRestoreTestOkRows.map((row) => [
      row.configId,
      row.startTime.getTime(),
    ])
  )

  const rowsByConfig = new Map<string, HistoryRow[]>()
  for (const row of rankedRows) {
    const list = rowsByConfig.get(row.configId)
    if (list) list.push(row)
    else rowsByConfig.set(row.configId, [row])
  }

  const countsByConfig = new Map<string, { success: number; failed: number }>()
  for (const row of runCounts) {
    const entry = countsByConfig.get(row.configId) ?? { success: 0, failed: 0 }
    entry[row.status as 'success' | 'failed'] = Number(row.total)
    countsByConfig.set(row.configId, entry)
  }

  const now = new Date()
  const backups: BackupMetricsInput[] = configs.map((config) => {
    const rows = rowsByConfig.get(config.id) ?? []
    const latest = latestByStart(rows)
    const latestFinished = latestByStart(
      rows.filter((row) => row.status !== 'running')
    )
    const latestSuccess = rows.find((row) => row.status === 'success') ?? null
    const counts = countsByConfig.get(config.id) ?? { success: 0, failed: 0 }

    return {
      id: config.id,
      name: config.name,
      enabled: config.enabled,
      overdue: isBackupOverdue(
        config,
        {
          latestRun: latest,
          lastSuccessEndedAt: latestSuccess?.endTime ?? null,
        },
        now,
        timeZone
      ),
      running: latest?.status === 'running',
      lastRunAtMs: latest ? latest.startTime.getTime() : null,
      lastRunSuccess:
        latest && latest.status !== 'running'
          ? latest.status === 'success'
          : null,
      lastSuccessAtMs: latestSuccess
        ? latestSuccess.startTime.getTime()
        : null,
      lastRestoreTestSuccessAtMs: restoreTestOkByConfig.get(config.id) ?? null,
      lastDurationSeconds: latestFinished
        ? secondsBetween(latestFinished.startTime, latestFinished.endTime)
        : null,
      lastSizeBytes: latestFinished?.totalSize ?? null,
      lastRunWarnings: latestFinished ? Boolean(latestFinished.hasWarnings) : null,
      runsSuccess: counts.success,
      runsFailed: counts.failed,
    }
  })

  const storage = peekBackupStorageStats()
  const storageDisk = await storageDiskSpace()
  // Cache only: null until a check finished (or when opt-out is on).
  const update = peekAppUpdateInfo()
  const checked =
    update && update.status !== 'disabled'
      ? {
          available: update.status === 'ok' ? update.updateAvailable : null,
          affecting: update.advisories.length,
        }
      : null

  return {
    version: APP_VERSION,
    backups,
    queuedRuns: getQueuedRunCount(),
    storageBytes: storage ? storage.totalBytes : null,
    lastRestoreSuccessAtMs: lastRestoreRows[0]
      ? lastRestoreRows[0].startTime.getTime()
      : null,
    dedupVerifyProblems: latestVerifyStatuses.filter(
      (row) => row.status === 'problems'
    ).length,
    lastVerifySuccessAtMs: lastVerifyOk[0]
      ? (lastVerifyOk[0].endTime ?? lastVerifyOk[0].startTime).getTime()
      : null,
    storageFreeBytes: storageDisk?.freeBytes ?? null,
    storageTotalBytes: storageDisk?.totalBytes ?? null,
    updateAvailable: checked ? checked.available : null,
    securityAdvisoriesAffecting: checked ? checked.affecting : null,
  }
}
