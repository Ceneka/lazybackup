/**
 * In-process FIFO queue for scheduled backup runs.
 *
 * Cron ticks, startup catch-up and automatic retries all enqueue here so N jobs
 * sharing one cron minute do not start at once. The concurrency limit lives in
 * Settings (`maxConcurrentRuns`, default 3). Manual "Run now" intentionally
 * bypasses the queue, but its `running` history row counts toward the total, so
 * queued jobs wait for it.
 *
 * Pure module: run/execute, the concurrency setting and the active-run counter
 * are injected, which keeps the queue testable without SQLite.
 */

export type RunQueueReason = 'schedule' | 'catch-up' | 'retry'

export type QueuedRun = {
  configId: string
  name: string
  reason: RunQueueReason
  queuedAt: Date
  /** Retry runs only: 1-based retry number. */
  retryAttempt?: number
  /** Retry runs only: configured retries for this chain. */
  retryTotal?: number
  /** Retry runs only: the failed history row that triggered the retry. */
  retryOfHistoryId?: string
}

/** Shape exposed by `/api/status`. */
export type QueuedRunSnapshot = {
  configId: string
  name: string
  queuedAt: string
  reason: RunQueueReason
}

export type QueueRunInput = Omit<QueuedRun, 'queuedAt'> & { queuedAt?: Date }

export type RunQueueOutcome =
  | { status: 'success'; historyId: string }
  | {
      status: 'failed'
      historyId: string
      errorMessage: string | null
      startedAt: Date
    }
  /** Fresh-config reload found the config gone/disabled, or a start conflict. */
  | { status: 'skipped'; historyId?: string; reason?: string }
  /** The run could not start and no history row exists. */
  | { status: 'error'; message: string }

export type RunQueueDeps = {
  run: (item: QueuedRun) => Promise<RunQueueOutcome>
  /** `maxConcurrentRuns` setting (already parsed). */
  getMaxConcurrent: () => Promise<number>
  /**
   * Count non-stale `running` history rows, excluding the configs the queue is
   * running itself (the queue counts those separately). Manual runs show up
   * here, so they occupy a slot.
   */
  countActiveRuns: (excludeConfigIds: readonly string[]) => Promise<number>
  /** Called once per dequeued run, before the next pump (retry decisions). */
  onFinished?: (item: QueuedRun, outcome: RunQueueOutcome) => void | Promise<void>
  now?: () => Date
  log?: (line: string) => void
}

export class RunQueue {
  private readonly queue: QueuedRun[] = []
  private readonly active = new Map<string, QueuedRun>()
  private pumping = false
  private pumpAgain = false

  constructor(private readonly deps: RunQueueDeps) {}

  /**
   * Append a run. Returns false when the config is already queued (dedupe by
   * config id) or currently running from this queue.
   */
  enqueue(input: QueueRunInput): boolean {
    if (this.queue.some((item) => item.configId === input.configId)) {
      return false
    }
    if (this.active.has(input.configId)) {
      return false
    }

    this.queue.push({
      ...input,
      queuedAt: input.queuedAt ?? (this.deps.now?.() ?? new Date()),
    })
    void this.pump()
    return true
  }

  /** True when this config is waiting in the queue or running from it. */
  has(configId: string): boolean {
    return (
      this.active.has(configId) ||
      this.queue.some((item) => item.configId === configId)
    )
  }

  /** Configs waiting for a slot, oldest first. */
  snapshot(): QueuedRunSnapshot[] {
    return this.queue.map((item) => ({
      configId: item.configId,
      name: item.name,
      queuedAt: item.queuedAt.toISOString(),
      reason: item.reason,
    }))
  }

  get queuedCount(): number {
    return this.queue.length
  }

  get activeCount(): number {
    return this.active.size
  }

  /**
   * Dispatch queued runs while a slot is free. Safe to call from several
   * places: overlapping calls are coalesced into one extra pass.
   */
  async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    this.pumping = true
    try {
      while (this.queue.length > 0) {
        const max = Math.max(1, Math.trunc(await this.deps.getMaxConcurrent()))
        // The queue's own runs are excluded from the DB counter (their history
        // row may not exist yet) and counted through `active` instead.
        const external = await this.deps.countActiveRuns([...this.active.keys()])
        if (external + this.active.size >= max) break

        const item = this.queue.shift()
        if (!item) break
        this.active.set(item.configId, item)
        this.dispatch(item)
      }
    } catch (error) {
      this.deps.log?.(
        `Run queue pump failed: ${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      this.pumping = false
      if (this.pumpAgain) {
        this.pumpAgain = false
        void this.pump()
      }
    }
  }

  private dispatch(item: QueuedRun): void {
    void (async () => {
      let outcome: RunQueueOutcome
      try {
        outcome = await this.deps.run(item)
      } catch (error) {
        outcome = {
          status: 'error',
          message: error instanceof Error ? error.message : String(error),
        }
      }

      // Release the slot before onFinished: a retry must be able to enqueue
      // (and another config to start) while it runs.
      this.active.delete(item.configId)
      try {
        await this.deps.onFinished?.(item, outcome)
      } catch (error) {
        this.deps.log?.(
          `Run queue finish hook failed for ${item.name}: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
      void this.pump()
    })()
  }
}
