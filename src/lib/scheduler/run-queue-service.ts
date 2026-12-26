/**
 * DB-backed wiring for the scheduled-run queue.
 *
 * Everything that runs on a schedule (cron tick, startup catch-up, automatic
 * retry) is enqueued here. Manual "Run now" bypasses the queue, but its
 * `running` history row is counted as an occupied slot so queued jobs wait.
 */

import type { BackupConfigWithEndpoints } from '@/lib/backup'
import {
  clearFailureNotificationDeferral,
  deferFailureNotification,
} from '@/lib/backup/failure-notify-defer'
import {
  exhaustRetryFailuresByIds,
  finalizeHistoryRetryFailure,
  loadActiveRetryFailures,
  lookupHistoryRetryState,
  markHistoryRetryScheduled,
} from '@/lib/backup/retry-state'
import { isRunActive } from '@/lib/backup/run-control'
import { selectStaleRunningIds } from '@/lib/backup/stale-running'
import { db } from '@/lib/db'
import { backupConfigs, backupHistory, settings } from '@/lib/db/schema'
import { subscribeBackupEvents } from '@/lib/events/backup-events'
import { and, desc, eq, gt, isNull, notInArray } from 'drizzle-orm'
import { automationHold } from '@/lib/recovery/pause'
import { waitScheduledJitter } from './jitter'
import {
  RunQueue,
  type QueuedRun,
  type QueuedRunSnapshot,
  type RunQueueOutcome,
} from './run-queue'
import { ScheduledRetryController } from './retry-runner'
import {
  MAX_CONCURRENT_RUNS_SETTING_KEY,
  SCHEDULED_RUN_RETRIES_SETTING_KEY,
  parseMaxConcurrentRuns,
  parseScheduledRunRetries,
} from './run-settings'

/** Relations a backup run needs from its config (see executeBackup). */
const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const

/**
 * Reload one runnable config with all endpoint relations. Used at dequeue time
 * so a run sees server/S3/Git edits made after it was scheduled, and so a
 * config disabled/deleted while queued is dropped.
 */
export async function loadRunnableBackupConfig(
  id: string
): Promise<BackupConfigWithEndpoints | null> {
  const config = await db.query.backupConfigs.findFirst({
    where: and(
      eq(backupConfigs.id, id),
      eq(backupConfigs.enabled, true),
      isNull(backupConfigs.copyOfConfigId)
    ),
    with: backupWithEndpoints,
  })
  return (config as BackupConfigWithEndpoints | undefined) ?? null
}

async function readSettingValue(key: string): Promise<string | null> {
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, key),
    columns: { value: true },
  })
  return row?.value ?? null
}

export async function getMaxConcurrentRuns(): Promise<number> {
  return parseMaxConcurrentRuns(
    await readSettingValue(MAX_CONCURRENT_RUNS_SETTING_KEY)
  )
}

export async function getScheduledRunRetries(): Promise<number> {
  return parseScheduledRunRetries(
    await readSettingValue(SCHEDULED_RUN_RETRIES_SETTING_KEY)
  )
}

/**
 * Count live `running` history rows not owned by this queue. Manual runs appear
 * here and occupy a concurrency slot for as long as they are alive; abandoned
 * rows do not.
 */
export async function countActiveRunningRuns(
  excludeConfigIds: readonly string[]
): Promise<number> {
  const rows = await db.query.backupHistory.findMany({
    where:
      excludeConfigIds.length > 0
        ? and(
            eq(backupHistory.status, 'running'),
            notInArray(backupHistory.configId, [...excludeConfigIds])
          )
        : eq(backupHistory.status, 'running'),
    columns: { id: true, status: true, startTime: true },
  })
  const abandoned = selectStaleRunningIds(
    rows,
    new Date(),
    undefined,
    isRunActive
  )
  return rows.length - abandoned.length
}

/** Is there a run for this config that started after `after`? */
async function hasNewerRun(configId: string, after: Date): Promise<boolean> {
  const row = await db.query.backupHistory.findFirst({
    where: and(
      eq(backupHistory.configId, configId),
      gt(backupHistory.startTime, after)
    ),
    orderBy: [desc(backupHistory.startTime)],
    columns: { id: true },
  })
  return Boolean(row)
}

/**
 * Prepend the retry marker to the stored log. `executeBackup` rewrites the log
 * at the end of the run, so this runs after it finishes (the webhook/events
 * already fired; only the history log gains the line).
 */
async function prependRetryLogHeader(
  item: QueuedRun,
  historyId: string
): Promise<void> {
  if (
    item.reason !== 'retry' ||
    !item.retryAttempt ||
    !item.retryTotal ||
    !item.retryOfHistoryId
  ) {
    return
  }

  try {
    const row = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, historyId),
      columns: { logOutput: true },
    })
    if (!row) return

    const { capLogOutput } = await import('@/lib/backup/history')
    const header = `Retry ${item.retryAttempt} of ${item.retryTotal} after failed run ${item.retryOfHistoryId}`
    const current = row.logOutput ?? ''
    await db
      .update(backupHistory)
      .set({
        logOutput: capLogOutput(current ? `${header}\n${current}` : header),
      })
      .where(eq(backupHistory.id, historyId))
  } catch (error) {
    console.warn(
      `Could not add the retry marker to history ${historyId}:`,
      error
    )
  }
}

async function storedFailureMessage(
  historyId: string,
  fallback: string | null
): Promise<string | null> {
  try {
    const row = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, historyId),
      columns: { errorMessage: true },
    })
    return row?.errorMessage ?? fallback
  } catch {
    return fallback
  }
}

/**
 * Create the history row under the per-config start lock, then execute the run.
 * Mirrors the manual entry point: an already-running config (or a running
 * linked copy of it) is skipped, never queued twice.
 */
async function startScheduledBackupRun(
  config: BackupConfigWithEndpoints,
  item: QueuedRun
): Promise<RunQueueOutcome> {
  const {
    assertCanStartBackup,
    isBackupStartConflictError,
    withBackupStartLock,
  } = await import('@/lib/backup/concurrent-run')

  let historyEntry
  try {
    // Create the history record under the same lock as manual runs so two
    // starts cannot both pass the running check. A parent also waits while a
    // linked copy is still reading its output.
    const { createBackupHistoryEntry } = await import('@/lib/backup/history')
    const { assertLinkedCopiesIdle } = await import(
      '@/lib/backup/linked-copy-runner'
    )
    historyEntry = await withBackupStartLock(config.id, async () => {
      await assertCanStartBackup(config.id)
      await assertLinkedCopiesIdle(config.id)
      return createBackupHistoryEntry(config.id, {
        backupName: config.name,
        retryAttempt: item.reason === 'retry' ? (item.retryAttempt ?? 1) : 0,
      })
    })
  } catch (error) {
    if (isBackupStartConflictError(error)) {
      console.log(
        `Skipping queued run for ${config.name}: already running (${error.historyId})`
      )
      return {
        status: 'skipped',
        historyId: error.historyId,
        reason: 'already-running',
      }
    }
    console.error(`Queued run for ${config.name} failed to start:`, error)
    return {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  // Only now is the run real: a start refused above must leave an armed retry
  // of this config in place.
  retryController.noteRunStarted(item.configId, item.reason)
  const historyId = historyEntry.id
  const startedAt = new Date(historyEntry.startTime)

  // If this queued run fails, write retry_state='pending' and let the retry
  // controller decide between scheduling a retry and firing the webhook.
  deferFailureNotification(historyId)
  try {
    try {
      const { executeBackup } = await import('@/lib/backup')
      await executeBackup(config, historyId)
      await prependRetryLogHeader(item, historyId)
      console.log(`Backup completed successfully for ${config.name}`)
      return { status: 'success', historyId }
    } catch (error) {
      // executeBackup records the failure in the DB and rethrows; read the
      // persisted message (it may be more specific than the thrown error).
      const errorMessage = await storedFailureMessage(
        historyId,
        error instanceof Error ? error.message : String(error)
      )
      await prependRetryLogHeader(item, historyId)
      console.error(`Backup failed for ${config.name}:`, error)
      return { status: 'failed', historyId, errorMessage, startedAt }
    }
  } finally {
    clearFailureNotificationDeferral(historyId)
  }
}

function createRetryController(): ScheduledRetryController {
  return new ScheduledRetryController({
    loadRetriesAllowed: getScheduledRunRetries,
    loadConfig: async (configId) =>
      db.query.backupConfigs.findFirst({
        where: eq(backupConfigs.id, configId),
        columns: {
          id: true,
          name: true,
          enabled: true,
          copyOfConfigId: true,
        },
      }),
    hasNewerRun,
    enqueue: (retry) => getQueue().enqueue(retry),
    markRetryScheduled: async (historyId, retryAt) => {
      await markHistoryRetryScheduled(historyId, retryAt)
    },
    finalizeRetryFailure: async (input) => {
      await finalizeHistoryRetryFailure(input)
    },
    lookupRetryState: (historyId) => lookupHistoryRetryState(historyId),
    loadPersistedRetryFailures: () => loadActiveRetryFailures(),
    exhaustRetryRows: async (historyIds) => {
      await exhaustRetryFailuresByIds(historyIds)
    },
    isQueuedOrRunning: (configId) => getQueue().has(configId),
    log: (line) => console.log(`[retry] ${line}`),
  })
}

// Instrumentation and route handlers can load separate copies of this module
// (see storage-stats / backup-events): keep the queue, its wakeup wiring and the
// retry chains on globalThis so the scheduler, `GET /api/status`, metrics and
// manual runs all see one queue.
type RunQueueGlobalState = {
  queue: RunQueue | null
  queueWakeupsWired: boolean
  retryController: ReturnType<typeof createRetryController> | null
}
type GlobalWithRunQueue = typeof globalThis & {
  __lazybackupRunQueue?: RunQueueGlobalState
}
const runQueueGlobal = globalThis as GlobalWithRunQueue
const state: RunQueueGlobalState =
  runQueueGlobal.__lazybackupRunQueue ??
  (runQueueGlobal.__lazybackupRunQueue = {
    queue: null,
    queueWakeupsWired: false,
    retryController: null,
  })
const retryController =
  state.retryController ?? (state.retryController = createRetryController())

async function runQueuedItem(item: QueuedRun): Promise<RunQueueOutcome> {
  const config = await loadRunnableBackupConfig(item.configId)
  if (!config) {
    // Any other run leaves an armed retry alone: its timer finds the same
    // config state and resolves the failed row with an alert.
    if (item.reason === 'retry') retryController.forget(item.configId)
    // A retry queued before the config was disabled/skipped must not disappear
    // without an alert. Deleted configs cascade their rows away (no webhook).
    if (item.reason === 'retry' && item.retryOfHistoryId) {
      try {
        const existing = await db.query.backupConfigs.findFirst({
          where: eq(backupConfigs.id, item.configId),
          columns: { id: true },
        })
        if (existing) {
          await finalizeHistoryRetryFailure({
            historyId: item.retryOfHistoryId,
            configId: item.configId,
            backupName: item.name,
            retryAttempts: Math.max(0, (item.retryAttempt ?? 1) - 1),
            notify: true,
            forceExhausted: true,
          })
        }
      } catch (error) {
        console.warn(
          `Could not resolve deferred failure for ${item.name}:`,
          error
        )
      }
    }
    console.log(
      `Skipping queued run for ${item.name}: configuration was deleted, disabled, or became a linked copy`
    )
    return { status: 'skipped', reason: 'not-runnable' }
  }

  return startScheduledBackupRun(config, item)
}


/**
 * A manual run never goes through the queue, so no queue event would fire when
 * it finishes. The finished event wakes the pump so configs waiting behind a
 * manual run start as soon as a slot frees up.
 */
function ensureQueueWakeups(): void {
  if (state.queueWakeupsWired) return
  state.queueWakeupsWired = true
  subscribeBackupEvents((event) => {
    if (event.type !== 'backup.finished') return
    void getQueue().pump()
  })
}

function getQueue(): RunQueue {
  if (!state.queue) {
    state.queue = new RunQueue({
      run: runQueuedItem,
      getMaxConcurrent: getMaxConcurrentRuns,
      countActiveRuns: countActiveRunningRuns,
      onFinished: async (item, outcome) => {
        if (outcome.status === 'success') {
          retryController.noteSucceeded(item.configId)
          return
        }
        if (outcome.status === 'failed') {
          await retryController.onRunFinished({
            configId: item.configId,
            name: item.name,
            reason: item.reason,
            outcome,
          })
          return
        }
        // Skipped (restore, repair or linked copy in progress) or failed to
        // start: a retry waiting on this slot must not vanish.
        await retryController.onRunNotStarted(item.configId)
      },
      log: (line) => console.log(`[run-queue] ${line}`),
    })
    ensureQueueWakeups()
  }
  return state.queue
}

/**
 * Startup: resume retry chains persisted in `backup_history` (future
 * `retry_at` re-arms its timer, overdue/pending rows retry soon with a small
 * stagger through the run queue). Idempotent per process.
 */
export async function resumeScheduledRetriesAtStartup() {
  return retryController.resumePersistedRetries()
}

/** Queued configs for `GET /api/status` and the Backups badges. */
export function getQueuedRuns(): QueuedRunSnapshot[] {
  return getQueue().snapshot()
}

/** Number of runs waiting for a slot (Prometheus gauge). */
export function getQueuedRunCount(): number {
  return getQueue().queuedCount
}

/**
 * Enqueue a scheduled run. Cron ticks apply a deterministic 0–30 s jitter
 * first; catch-up and retries enqueue immediately.
 */
export async function enqueueScheduledRun(
  config: { id: string; name: string },
  reason: 'schedule' | 'catch-up' = 'schedule'
): Promise<boolean> {
  if (reason === 'schedule') {
    await waitScheduledJitter(config.id, {
      log: (line) => console.log(`[schedule] ${config.name}: ${line}`),
    })
  }

  const hold = automationHold()
  if (hold) {
    console.log(`Skipping ${reason} run of ${config.name}: ${hold}`)
    return false
  }

  const queued = getQueue().enqueue({
    configId: config.id,
    name: config.name,
    reason,
  })
  if (!queued) {
    console.log(
      `Skipping ${reason} enqueue for ${config.name}: already queued or running`
    )
  }
  return queued
}
