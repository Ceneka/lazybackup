/**
 * In-memory retry chains for failed scheduled runs.
 *
 * The retry timer and attempt counters live in process memory: a restart
 * forgets pending retries (scheduled ticks and the opt-in startup catch-up
 * cover downtime). The queue still dedupes runs and the per-config start lock
 * prevents overlapping attempts.
 *
 * Pure module with injected timers/DB reads, so backoff timing is testable.
 */

import type { LookupRetryState } from '@/lib/backup/retry-state'
import { decideScheduledRetry } from './retry-policy'
import type { RunQueueOutcome, RunQueueReason } from './run-queue'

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

export class ScheduledRetryController {
  /** Retries already used in the current failure chain, per config. */
  private readonly retriesUsed = new Map<string, number>()
  /** Pending retry timers, per config. */
  private readonly timers = new Map<string, unknown>()

  constructor(private readonly deps: ScheduledRetryDeps) {}

  /**
   * A run is about to execute. A fresh scheduled/catch-up run starts a new
   * failure chain (which also makes a queued retry redundant); a retry keeps
   * its chain.
   */
  noteRunStarted(configId: string, reason: RunQueueReason): void {
    if (reason === 'retry') return
    this.forget(configId)
  }

  noteSucceeded(configId: string): void {
    this.forget(configId)
  }

  /** Drop the chain and any pending retry (config deleted/disabled/skipped). */
  forget(configId: string): void {
    this.retriesUsed.delete(configId)
    const timer = this.timers.get(configId)
    if (timer === undefined) return
    this.timers.delete(configId)
    ;(this.deps.clearTimer ?? defaultClearTimer)(timer)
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

    const timer = (this.deps.setTimer ?? defaultSetTimer)(() => {
      this.timers.delete(configId)
      void this.fireRetry({
        configId,
        name,
        attempt,
        total,
        failedHistoryId,
        failedStartedAt,
        errorMessage,
      })
    }, decision.delayMs)
    this.timers.set(configId, timer)

    this.deps.log?.(
      `Retry ${attempt}/${total} for ${name} in ${Math.round(
        decision.delayMs / 60_000
      )} min (after failed run ${failedHistoryId})`
    )
  }

  /** Timer fired: re-check the config/queue, then enqueue the retry run. */
  private async fireRetry(input: {
    configId: string
    name: string
    attempt: number
    total: number
    failedHistoryId: string
    failedStartedAt: Date
    errorMessage?: string | null
  }): Promise<void> {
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
