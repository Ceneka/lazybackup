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

export type ScheduledRetryDeps = {
  /** `scheduledRunRetries` setting (already parsed). */
  loadRetriesAllowed: () => Promise<number>
  loadConfig: (configId: string) => Promise<RetryConfigRow | null | undefined>
  /** True when a history row for this config started after `after`. */
  hasNewerRun: (configId: string, after: Date) => Promise<boolean>
  enqueue: (item: RetryEnqueueInput) => boolean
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
      return
    }

    this.retriesUsed.set(configId, decision.attempt)
    const failedHistoryId = outcome.historyId
    const failedStartedAt = outcome.startedAt
    const attempt = decision.attempt
    const total = retriesAllowed

    const timer = (this.deps.setTimer ?? defaultSetTimer)(() => {
      this.timers.delete(configId)
      void this.fireRetry({
        configId,
        name,
        attempt,
        total,
        failedHistoryId,
        failedStartedAt,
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
  }): Promise<void> {
    try {
      const config = await this.deps.loadConfig(input.configId)
      if (!config || config.enabled === false || config.copyOfConfigId) {
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: configuration is gone or disabled`
        )
        return
      }

      if (await this.deps.hasNewerRun(input.configId, input.failedStartedAt)) {
        this.forget(input.configId)
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: a newer run already started`
        )
        return
      }

      const queued = this.deps.enqueue({
        configId: input.configId,
        name: config.name,
        reason: 'retry',
        retryAttempt: input.attempt,
        retryTotal: input.total,
        retryOfHistoryId: input.failedHistoryId,
      })

      if (!queued) {
        this.deps.log?.(
          `Retry ${input.attempt}/${input.total} for ${input.name} skipped: already queued or running`
        )
      }
    } catch (error) {
      this.deps.log?.(
        `Retry ${input.attempt}/${input.total} for ${input.name} failed to enqueue: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
}
