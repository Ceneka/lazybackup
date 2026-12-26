/**
 * Retry chains for failed scheduled runs.
 *
 * Retry timers and attempt counters live in process memory for the running
 * process, but the failed row persists `retry_state`, `retry_at` and the retry
 * number (`retry_attempt`) so a restart can resume pending/scheduled chains
 * instead of abandoning them. `resumePersistedRetries` re-arms future timers
 * and queues overdue/pending retries with a small stagger through the same run
 * queue. The queue still dedupes runs and the per-config start lock prevents
 * overlapping attempts.
 *
 * Pure module with injected timers/DB reads, so backoff and startup timing are
 * testable.
 */

import type {
  LookupRetryState,
  PersistedActiveRetryFailure,
} from '@/lib/backup/retry-state'
import {
  MAX_SCHEDULED_RETRY_AGE_MS,
  decideScheduledRetry,
} from './retry-policy'
import type { RunQueueOutcome, RunQueueReason } from './run-queue'

/** Let the app finish booting before resuming overdue/pending retries. */
export const STARTUP_RETRY_START_DELAY_MS = 30_000
/** Spread overdue/pending retries across configs so they do not burst. */
export const STARTUP_RETRY_STAGGER_MS = 5_000

/**
 * A retry that comes due while a restore, repair or linked copy holds the
 * config tries again after this delay, this many times, and then alerts.
 */
export const RETRY_BLOCKED_DELAY_MS = 10 * 60_000
export const RETRY_BLOCKED_MAX_WAITS = 12

export type ResumePersistedRetriesOptions = {
  startDelayMs?: number
  staggerMs?: number
  maxAgeMs?: number
}

export type ResumePersistedRetriesSummary = {
  resumed: number
  finalized: number
  exhaustedOlder: number
}

export type FailedRunOutcome = Extract<RunQueueOutcome, { status: 'failed' }>

export type FinishedScheduledRun = {
  configId: string
  name: string
  reason: RunQueueReason
  outcome: FailedRunOutcome
}

export type RetryConfigRow = {
  id: string
  name: string
  enabled?: boolean
  copyOfConfigId?: string | null
}

export type RetryEnqueueInput = {
  configId: string
  name: string
  reason: 'retry'
  retryAttempt: number
  retryTotal: number
  retryOfHistoryId: string
}

export type RetryFinalizeInput = {
  historyId: string
  configId: string
  backupName?: string | null
  errorMessage?: string | null
  /** Retries already performed in the chain (0 = never retried). */
  retryAttempts: number
  /** Fire the failure webhook for this row. */
  notify: boolean
  /** Retry was abandoned before running; mark exhausted even without attempts. */
  forceExhausted?: boolean
}

export type ScheduledRetryDeps = {
  /** `scheduledRunRetries` setting (already parsed). */
  loadRetriesAllowed: () => Promise<number>
  loadConfig: (configId: string) => Promise<RetryConfigRow | null | undefined>
  /** True when a history row for this config started after `after`. */
  hasNewerRun: (configId: string, after: Date) => Promise<boolean>
  enqueue: (item: RetryEnqueueInput) => boolean
  /** Persist `retry_state='scheduled'` + `retry_at` on the failed row. */
  markRetryScheduled?: (historyId: string, retryAt: Date) => Promise<void>
  /** Resolve a stopped chain: webhook + exhausted (or NULL when never retried). */
  finalizeRetryFailure?: (input: RetryFinalizeInput) => Promise<void>
  /** Current retry_state of a failed row (newer-run resolution checks). */
  lookupRetryState?: (historyId: string) => Promise<LookupRetryState>
  /** Active pending/scheduled rows loaded from the DB at startup. */
  loadPersistedRetryFailures?: () => Promise<PersistedActiveRetryFailure[]>
  /** Mark older active rows of a config exhausted without a webhook. */
  exhaustRetryRows?: (historyIds: string[]) => Promise<void>
  /** True when the run queue already holds or runs this config. */
  isQueuedOrRunning?: (configId: string) => boolean
  now?: () => Date
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  log?: (line: string) => void
}

function defaultSetTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(fn, ms)
  timer.unref?.()
  return timer
}

function defaultClearTimer(timer: unknown): void {
  clearTimeout(timer as ReturnType<typeof setTimeout>)
}

type RetryTimerInput = {
  configId: string
  name: string
  attempt: number
  total: number
  failedHistoryId: string
  failedStartedAt: Date
  errorMessage?: string | null
  /** Times this retry already came due and could not start. */
  blockedWaits?: number
}

export class ScheduledRetryController {
  /** Retries already used in the current failure chain, per config. */
  private readonly retriesUsed = new Map<string, number>()
  /** Pending retry timers, per config. */
  private readonly timers = new Map<string, unknown>()
  /** Retries handed to the queue whose run has not started yet, per config. */
  private readonly awaitingStart = new Map<string, RetryTimerInput>()
  /** Persisted rows already handled by startup resume (idempotency). */
  private readonly handledPersistedRetries = new Set<string>()
  private resumePromise: Promise<ResumePersistedRetriesSummary> | null = null

  constructor(private readonly deps: ScheduledRetryDeps) {}

  /**
   * Re-attach pending/scheduled retry chains after a restart.
   *
   * For each config only its newest active row is resumed; older active rows
   * are exhausted silently. Future `retry_at` timers are re-armed for the
   * remaining delay; overdue scheduled rows and `pending` rows (the process
   * died before scheduling) are queued soon with a per-config stagger through
   * the shared run queue. Policy rejections (disabled/deleted config, newer
   * run, exhausted chain, non-retryable error, too old) resolve exhausted with
   * one webhook unless another run already resolved the row.
   *
   * Idempotent: re-invoking skips already handled rows/timers.
   */
  async resumePersistedRetries(
    options: ResumePersistedRetriesOptions = {}
  ): Promise<ResumePersistedRetriesSummary> {
    const summary: ResumePersistedRetriesSummary = {
      resumed: 0,
      finalized: 0,
      exhaustedOlder: 0,
    }
    if (!this.deps.loadPersistedRetryFailures) return summary
    if (this.resumePromise) return this.resumePromise

    this.resumePromise = this.doResumePersistedRetries(options, summary)
    try {
      return await this.resumePromise
    } finally {
      this.resumePromise = null
    }
  }

  private async doResumePersistedRetries(
    options: ResumePersistedRetriesOptions,
    summary: ResumePersistedRetriesSummary
  ): Promise<ResumePersistedRetriesSummary> {
    let rows: PersistedActiveRetryFailure[]
    try {
      rows = await this.deps.loadPersistedRetryFailures!()
    } catch (error) {
      this.deps.log?.(
        `Could not load persisted retries: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return summary
    }

    const unhandled = rows
      .filter(
        (row) =>
          !this.handledPersistedRetries.has(row.historyId) &&
          (row.retryState === 'pending' || row.retryState === 'scheduled')
      )
      .slice()
      .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
    if (unhandled.length === 0) return summary

    const groups = new Map<string, PersistedActiveRetryFailure[]>()
    for (const row of unhandled) {
      const list = groups.get(row.configId)
      if (list) list.push(row)
      else groups.set(row.configId, [row])
    }

    // Oldest active failure first so overdue chains resume in age order.
    const ordered = [...groups.entries()].sort((a, b) => {
      const diff =
        a[1][0]!.startedAt.getTime() - b[1][0]!.startedAt.getTime()
      return diff !== 0 ? diff : a[0].localeCompare(b[0])
    })

    const now = this.deps.now?.() ?? new Date()
    const startDelayMs = Math.max(
      0,
      options.startDelayMs ?? STARTUP_RETRY_START_DELAY_MS
    )
    const staggerMs = Math.max(
      0,
      options.staggerMs ?? STARTUP_RETRY_STAGGER_MS
    )
    const maxAgeMs = options.maxAgeMs ?? MAX_SCHEDULED_RETRY_AGE_MS
    let dueIndex = 0

    for (const [configId, group] of ordered) {
      const newest = group[0]!
      const olderIds = group.slice(1).map((row) => row.historyId)
      this.handledPersistedRetries.add(newest.historyId)
      for (const id of olderIds) this.handledPersistedRetries.add(id)

      if (olderIds.length > 0) {
        this.deps.log?.(
          `Exhausting ${olderIds.length} older active retry failure(s) for config ${configId}`
        )
        summary.exhaustedOlder += olderIds.length
        if (this.deps.exhaustRetryRows) {
          try {
            await this.deps.exhaustRetryRows(olderIds)
          } catch (error) {
            this.deps.log?.(
              `Could not exhaust older retry failures for config ${configId}: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          }
        }
      }

      if (this.timers.has(configId)) {
        this.deps.log?.(
          `Retry for config ${configId} is already armed; skipping duplicate resume`
        )
        continue
      }

      try {
        const result = await this.resumePersistedRetry({
          configId,
          row: newest,
          now,
          startDelayMs,
          staggerMs,
          maxAgeMs,
          dueIndex,
        })
        if (result.resumed) summary.resumed += 1
        if (result.finalized) summary.finalized += 1
        if (result.usedDueSlot) dueIndex += 1
      } catch (error) {
        this.deps.log?.(
          `Could not resume retry for config ${configId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
    }

    return summary
  }

  private async resumePersistedRetry(input: {
    configId: string
    row: PersistedActiveRetryFailure
    now: Date
    startDelayMs: number
    staggerMs: number
    maxAgeMs: number
    dueIndex: number
  }): Promise<{
    resumed: boolean
    finalized: boolean
    usedDueSlot: boolean
  }> {
    const { configId, row, now } = input
    const [retriesAllowed, config] = await Promise.all([
      this.deps.loadRetriesAllowed(),
      this.deps.loadConfig(configId),
    ])

    const configState = !config
      ? 'deleted'
      : config.enabled === false || config.copyOfConfigId
        ? 'disabled'
        : 'runnable'
    const newerRunStarted =
      configState === 'runnable'
        ? await this.deps.hasNewerRun(configId, row.startedAt)
        : false
    const failureAt = row.endedAt ?? row.startedAt
    const decision = decideScheduledRetry({
      retriesAllowed,
      retriesUsed: row.retryAttempts,
      errorMessage: row.errorMessage,
      configState,
      newerRunStarted,
      failureAgeMs: now.getTime() - failureAt.getTime(),
      maxRetryAgeMs: input.maxAgeMs,
    })
    const displayName = config?.name ?? configId

    if (!decision.retry) {
      this.forget(configId)
      this.deps.log?.(`Retry skipped for ${displayName}: ${decision.reason}`)

      if (decision.reason === 'newer-run') {
        if (await this.isResolved(row.historyId)) {
          this.deps.log?.(
            `Failed run ${row.historyId} was resolved by a newer run`
          )
          return { resumed: false, finalized: false, usedDueSlot: false }
        }
      }

      await this.finalizeFailure({
        historyId: row.historyId,
        configId,
        backupName: config?.name,
        errorMessage: row.errorMessage,
        retryAttempts: row.retryAttempts,
        notify: true,
        forceExhausted: true,
      })
      return { resumed: false, finalized: true, usedDueSlot: false }
    }

    this.retriesUsed.set(configId, decision.attempt)
    const nowMs = now.getTime()
    const scheduledAt =
      row.retryState === 'scheduled' &&
      row.retryAt != null &&
      row.retryAt.getTime() > nowMs
        ? row.retryAt
        : null

    let delayMs: number
    let usedDueSlot = false
    if (scheduledAt) {
      delayMs = scheduledAt.getTime() - nowMs
    } else {
      delayMs = input.startDelayMs + input.dueIndex * input.staggerMs
      usedDueSlot = true
      await this.scheduleRetryState(
        row.historyId,
        new Date(nowMs + delayMs)
      )
    }

    const attempt = decision.attempt
    const total = retriesAllowed
    const failedHistoryId = row.historyId
    const failedStartedAt = row.startedAt
    const errorMessage = row.errorMessage
    this.armTimer(
      {
        configId,
        name: displayName,
        attempt,
        total,
        failedHistoryId,
        failedStartedAt,
        errorMessage,
      },
      delayMs
    )

    this.deps.log?.(
      `Resuming retry ${attempt}/${total} for ${displayName} in ${Math.round(
        delayMs / 1000
      )} s (after failed run ${failedHistoryId})`
    )
    return { resumed: true, finalized: false, usedDueSlot }
  }

  /**
   * A run is about to execute. A fresh scheduled/catch-up run starts a new
   * failure chain (which also makes a queued retry redundant); a retry keeps
   * its chain.
   */
  noteRunStarted(configId: string, reason: RunQueueReason): void {
    this.awaitingStart.delete(configId)
    if (reason === 'retry') return
    this.forget(configId)
  }

  noteSucceeded(configId: string): void {
    this.forget(configId)
  }

  /** Drop the chain and any pending retry (config deleted/disabled/skipped). */
  forget(configId: string): void {
    this.retriesUsed.delete(configId)
    this.awaitingStart.delete(configId)
    const timer = this.timers.get(configId)
    if (timer === undefined) return
    this.timers.delete(configId)
    ;(this.deps.clearTimer ?? defaultClearTimer)(timer)
  }

  /**
   * A queued run of this config ended without starting. If a retry was relying
   * on it, wait and try again a bounded number of times, then resolve the
   * failed row with its alert. Otherwise there is nothing to do.
   */
  async onRunNotStarted(configId: string): Promise<void> {
    const retry = this.awaitingStart.get(configId)
    if (!retry) return
    this.awaitingStart.delete(configId)
    const blockedWaits = (retry.blockedWaits ?? 0) + 1

    if (blockedWaits > RETRY_BLOCKED_MAX_WAITS) {
      this.forget(configId)
      this.deps.log?.(
        `Retry ${retry.attempt}/${retry.total} for ${retry.name} abandoned: it could not start`
      )
      await this.finalizeSkippedRetry(retry, Math.max(0, retry.attempt - 1))
      return
    }

    const now = this.deps.now?.() ?? new Date()
    this.armTimer({ ...retry, blockedWaits }, RETRY_BLOCKED_DELAY_MS)
    this.deps.log?.(
      `Retry ${retry.attempt}/${retry.total} for ${retry.name} could not start; trying again in ${
        RETRY_BLOCKED_DELAY_MS / 60_000
      } min`
    )
    await this.scheduleRetryState(
      retry.failedHistoryId,
      new Date(now.getTime() + RETRY_BLOCKED_DELAY_MS)
    )
  }

  private armTimer(input: RetryTimerInput, delayMs: number): void {
    const timer = (this.deps.setTimer ?? defaultSetTimer)(() => {
      this.timers.delete(input.configId)
      void this.fireRetry(input)
    }, delayMs)
    this.timers.set(input.configId, timer)
  }

  /** Number of pending retry timers; used by tests and diagnostics. */
  get pendingCount(): number {
    return this.timers.size
  }

  private async scheduleRetryState(
    historyId: string,
    retryAt: Date
  ): Promise<void> {
    if (!this.deps.markRetryScheduled) return
    try {
      await this.deps.markRetryScheduled(historyId, retryAt)
    } catch (error) {
      this.deps.log?.(
        `Could not mark retry scheduled for history ${historyId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  private async finalizeFailure(input: RetryFinalizeInput): Promise<void> {
    if (!this.deps.finalizeRetryFailure) return
    try {
      await this.deps.finalizeRetryFailure(input)
    } catch (error) {
      this.deps.log?.(
        `Could not finalize failed run ${input.historyId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }

  /** True when another run already recovered/exhausted the row (or deleted it). */
  private async isResolved(historyId: string): Promise<boolean> {
    if (!this.deps.lookupRetryState) return false
    try {
      const state = await this.deps.lookupRetryState(historyId)
      return state === 'recovered' || state === 'exhausted' || state === 'missing'
    } catch (error) {
      this.deps.log?.(
        `Could not read retry state for ${historyId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      return false
    }
  }

  /** Abandoned retry before it ran: alert unless another run resolved the row. */
  private async finalizeSkippedRetry(
    input: {
      configId: string
      name: string
      failedHistoryId: string
      errorMessage?: string | null
    },
    retryAttempts: number
  ): Promise<void> {
    if (await this.isResolved(input.failedHistoryId)) return
    await this.finalizeFailure({
      historyId: input.failedHistoryId,
      configId: input.configId,
      backupName: input.name,
      errorMessage: input.errorMessage,
      retryAttempts,
      notify: true,
      forceExhausted: true,
    })
  }

  /**
   * Called after a queued run finishes with `failed`. Schedules the next retry
   * (or drops the chain) according to `decideScheduledRetry`.
   */
  async onRunFinished(run: FinishedScheduledRun): Promise<void> {
    const { configId, name, outcome } = run
    this.awaitingStart.delete(configId)
    const used = this.retriesUsed.get(configId) ?? 0

    const [retriesAllowed, config] = await Promise.all([
      this.deps.loadRetriesAllowed(),
      this.deps.loadConfig(configId),
    ])

    const configState = !config
      ? 'deleted'
      : config.enabled === false || config.copyOfConfigId
        ? 'disabled'
        : 'runnable'

    const newerRunStarted =
      configState === 'runnable'
        ? await this.deps.hasNewerRun(configId, outcome.startedAt)
        : false

    const decision = decideScheduledRetry({
      retriesAllowed,
      retriesUsed: used,
      errorMessage: outcome.errorMessage,
      configState,
      newerRunStarted,
    })

    if (!decision.retry) {
      this.forget(configId)
      this.deps.log?.(`Retry skipped for ${name}: ${decision.reason}`)

      // Deleted rows cascade away; cancelled runs already followed their own
      // non-deferred path (user cancel silent, time limit alerted immediately).
      if (decision.reason === 'deleted' || decision.reason === 'cancelled') {
        return
      }

      if (decision.reason === 'newer-run') {
        // No alert if the newer run resolved the old failure (success →
        // recovered, non-deferred failure → exhausted already alerted).
        if (await this.isResolved(outcome.historyId)) {
          this.deps.log?.(
            `Failed run ${outcome.historyId} was resolved by a newer run`
          )
          return
        }
      }

      await this.finalizeFailure({
        historyId: outcome.historyId,
        configId,
        backupName: name,
        errorMessage: outcome.errorMessage,
        retryAttempts: used,
        notify: true,
      })
      return
    }

    this.retriesUsed.set(configId, decision.attempt)
    const failedHistoryId = outcome.historyId
    const failedStartedAt = outcome.startedAt
    const attempt = decision.attempt
    const total = retriesAllowed
    const errorMessage = outcome.errorMessage
    const now = this.deps.now?.() ?? new Date()
    const retryAt = new Date(now.getTime() + decision.delayMs)
    await this.scheduleRetryState(failedHistoryId, retryAt)

    this.armTimer(
      {
        configId,
        name,
        attempt,
        total,
        failedHistoryId,
        failedStartedAt,
        errorMessage,
      },
      decision.delayMs
    )

    this.deps.log?.(
      `Retry ${attempt}/${total} for ${name} in ${Math.round(
        decision.delayMs / 60_000
      )} min (after failed run ${failedHistoryId})`
    )
  }

  /** Timer fired: re-check the config/queue, then enqueue the retry run. */
  private async fireRetry(input: RetryTimerInput): Promise<void> {
    const retryAttempts = Math.max(0, input.attempt - 1)
    try {
      const config = await this.deps.loadConfig(input.configId)
      if (!config) {
        // Deleted config: its history rows cascade away, nothing to alert.
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: configuration is gone or disabled`
        )
        return
      }
      if (config.enabled === false || config.copyOfConfigId) {
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: configuration is gone or disabled`
        )
        await this.finalizeSkippedRetry(input, retryAttempts)
        return
      }

      if (await this.deps.hasNewerRun(input.configId, input.failedStartedAt)) {
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: a newer run already started`
        )
        await this.finalizeSkippedRetry(input, retryAttempts)
        return
      }

      let queued = false
      // Before enqueueing: the queue may finish with it right away.
      this.awaitingStart.set(input.configId, input)
      try {
        queued = this.deps.enqueue({
          configId: input.configId,
          name: config.name,
          reason: 'retry',
          retryAttempt: input.attempt,
          retryTotal: input.total,
          retryOfHistoryId: input.failedHistoryId,
        })
      } catch (enqueueError) {
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} failed to enqueue: ${
            enqueueError instanceof Error
              ? enqueueError.message
              : String(enqueueError)
          }`
        )
        await this.finalizeSkippedRetry(input, retryAttempts)
        return
      }

      if (!queued) {
        if (this.deps.isQueuedOrRunning?.(input.configId)) {
          // Another run (catch-up/schedule/retry) already owns this config in
          // the queue. Let it resolve the chain instead of alerting early; if
          // it never starts, `onRunNotStarted` takes the retry up again.
          this.deps.log?.(
            `Retry ${input.attempt}/${input.total} for ${input.name} skipped: already queued or running (leaving resolution to that run)`
          )
          return
        }
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: already queued or running`
        )
        await this.finalizeSkippedRetry(input, retryAttempts)
      }
    } catch (error) {
      this.forget(input.configId)
      this.deps.log?.(
        `Retry ${input.attempt}/${input.total} for ${input.name} failed to enqueue: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      await this.finalizeSkippedRetry(input, retryAttempts)
    }
  }
}
