import { describe, expect, test } from 'bun:test'
import type {
  LookupRetryState,
  PersistedActiveRetryFailure,
} from '@/lib/backup/retry-state'
import { SCHEDULED_RETRY_BACKOFF_MS } from './retry-policy'
import {
  RETRY_BLOCKED_DELAY_MS,
  RETRY_BLOCKED_MAX_WAITS,
  ScheduledRetryController,
  STARTUP_RETRY_STAGGER_MS,
  STARTUP_RETRY_START_DELAY_MS,
  type FailedRunOutcome,
  type RetryConfigRow,
  type RetryEnqueueInput,
  type RetryFinalizeInput,
} from './retry-runner'
import { INTERRUPTED_RUN_MESSAGE } from '@/lib/backup/interrupted-runs'

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

type Timer = { fn: () => void; ms: number }

function harness(over: {
  retries?: number
  configs?: Map<string, RetryConfigRow | null>
  newerRuns?:
    | boolean
    | ((configId?: string, after?: Date) => boolean)
  retryStates?: Map<string, LookupRetryState>
  enqueueAllowed?: boolean
  persisted?: PersistedActiveRetryFailure[]
  queued?: boolean | (() => boolean)
  now?: Date
} = {}) {
  const timers: Timer[] = []
  const enqueued: RetryEnqueueInput[] = []
  const logs: string[] = []
  const scheduled: Array<{ historyId: string; retryAt: Date }> = []
  const finalized: RetryFinalizeInput[] = []
  const exhaustedRows: string[] = []
  const retryStates = over.retryStates ?? new Map<string, LookupRetryState>()
  const now = over.now ?? new Date('2026-12-12T10:05:00.000Z')
  const configs =
    over.configs ??
    new Map<string, RetryConfigRow | null>([
      ['cfg-1', { id: 'cfg-1', name: 'Nightly', enabled: true }],
    ])

  const controller = new ScheduledRetryController({
    loadRetriesAllowed: async () => over.retries ?? 3,
    loadConfig: async (id) => configs.get(id),
    hasNewerRun: async (configId, after) =>
      typeof over.newerRuns === 'function'
        ? over.newerRuns(configId, after)
        : (over.newerRuns ?? false),
    enqueue: (item) => {
      if (over.enqueueAllowed === false) return false
      enqueued.push(item)
      return true
    },
    markRetryScheduled: async (historyId, retryAt) => {
      scheduled.push({ historyId, retryAt })
    },
    finalizeRetryFailure: async (input) => {
      finalized.push(input)
    },
    lookupRetryState: async (historyId) => retryStates.get(historyId) ?? 'pending',
    loadPersistedRetryFailures: async () => over.persisted ?? [],
    exhaustRetryRows: async (historyIds) => {
      exhaustedRows.push(...historyIds)
    },
    isQueuedOrRunning: () =>
      typeof over.queued === 'function' ? over.queued() : (over.queued ?? false),
    now: () => now,
    setTimer: (fn, ms) => {
      const timer: Timer = {
        ms,
        fn: () => {
          const index = timers.indexOf(timer)
          if (index >= 0) timers.splice(index, 1)
          fn()
        },
      }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer) => {
      const index = timers.indexOf(timer as Timer)
      if (index >= 0) timers.splice(index, 1)
    },
    log: (line) => logs.push(line),
  })

  return {
    controller,
    timers,
    enqueued,
    logs,
    configs,
    scheduled,
    finalized,
    exhaustedRows,
    retryStates,
    now,
  }
}

function persisted(
  historyId: string,
  over: Partial<PersistedActiveRetryFailure> = {}
): PersistedActiveRetryFailure {
  return {
    historyId,
    configId: 'cfg-1',
    startedAt: new Date('2026-12-12T10:00:00.000Z'),
    endedAt: new Date('2026-12-12T10:00:05.000Z'),
    errorMessage: 'ssh: connection timed out',
    retryState: 'pending',
    retryAt: null,
    retryAttempts: 0,
    ...over,
  }
}

function failed(
  historyId: string,
  over: {
    configId?: string
    name?: string
    errorMessage?: string | null
    startedAt?: Date
  } = {}
): FailedRunOutcome {
  return {
    status: 'failed',
    historyId,
    errorMessage:
      over.errorMessage === undefined
        ? 'ssh: connection timed out'
        : over.errorMessage,
    startedAt: over.startedAt ?? new Date('2026-12-12T10:00:00.000Z'),
  }
}

describe('ScheduledRetryController', () => {
  test('schedules 5/15/45 min retries and stops when exhausted', async () => {
    const { controller, timers, enqueued } = harness({ retries: 3 })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers.map((timer) => timer.ms)).toEqual([
      SCHEDULED_RETRY_BACKOFF_MS[0],
    ])

    timers[0].fn()
    await flush()
    expect(enqueued).toEqual([
      {
        configId: 'cfg-1',
        name: 'Nightly',
        reason: 'retry',
        retryAttempt: 1,
        retryTotal: 3,
        retryOfHistoryId: 'h1',
      },
    ])

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'retry',
      outcome: failed('h2'),
    })
    expect(timers.map((timer) => timer.ms)).toEqual([
      SCHEDULED_RETRY_BACKOFF_MS[1],
    ])

    timers[0].fn()
    await flush()
    expect(enqueued.at(-1)?.retryAttempt).toBe(2)

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'retry',
      outcome: failed('h3'),
    })
    expect(timers.map((timer) => timer.ms)).toEqual([
      SCHEDULED_RETRY_BACKOFF_MS[2],
    ])

    timers[0].fn()
    await flush()
    expect(enqueued.at(-1)?.retryAttempt).toBe(3)

    // Third retry failed too: the chain is exhausted.
    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'retry',
      outcome: failed('h4'),
    })
    expect(timers).toHaveLength(0)
    expect(controller.pendingCount).toBe(0)
  })

  test('defaults to a single retry when the setting is 1', async () => {
    const { controller, timers } = harness({ retries: 1 })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    timers[0].fn()
    await flush()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'retry',
      outcome: failed('h2'),
    })
    expect(timers).toHaveLength(0)
  })

  test('does not schedule a retry for cancelled failures', async () => {
    const { controller, timers, logs } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1', { errorMessage: 'Cancelled by user' }),
    })

    expect(timers).toHaveLength(0)
    expect(logs.some((line) => line.includes('cancelled'))).toBe(true)
  })

  test('drops the retry when the config was disabled or deleted', async () => {
    const configs = new Map<string, RetryConfigRow | null>([
      ['disabled', { id: 'disabled', name: 'Off', enabled: false }],
      ['deleted', null],
    ])
    const { controller, timers } = harness({ configs })

    await controller.onRunFinished({
      configId: 'disabled',
      name: 'Off',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    await controller.onRunFinished({
      configId: 'deleted',
      name: 'Gone',
      reason: 'schedule',
      outcome: failed('h2'),
    })

    expect(timers).toHaveLength(0)
  })

  test('skips the retry at fire time when a newer run started', async () => {
    let newerRun = false
    const { controller, timers, enqueued, logs } = harness({
      newerRuns: () => newerRun,
    })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    newerRun = true
    timers[0].fn()
    await flush()

    expect(enqueued).toHaveLength(0)
    expect(logs.some((line) => line.includes('newer run'))).toBe(true)
    expect(controller.pendingCount).toBe(0)
  })

  test('skips the retry at fire time when the config was disabled meanwhile', async () => {
    const { controller, timers, enqueued, configs } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    configs.set('cfg-1', {
      id: 'cfg-1',
      name: 'Nightly',
      enabled: false,
    })
    timers[0].fn()
    await flush()

    expect(enqueued).toHaveLength(0)
  })

  test('a fresh scheduled run resets the chain and cancels a pending retry', async () => {
    const { controller, timers } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    controller.noteRunStarted('cfg-1', 'schedule')
    expect(timers).toHaveLength(0)
    expect(controller.pendingCount).toBe(0)

    // The new chain starts at retry 1 / 5 min again.
    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h2'),
    })
    expect(timers.map((timer) => timer.ms)).toEqual([
      SCHEDULED_RETRY_BACKOFF_MS[0],
    ])
  })

  test('success clears the chain', async () => {
    const { controller, timers, finalized } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    controller.noteSucceeded('cfg-1')
    expect(timers).toHaveLength(0)
    expect(controller.pendingCount).toBe(0)
    expect(finalized).toHaveLength(0)
  })

  test('does not enqueue twice when the queue already holds the config', async () => {
    const timers: Timer[] = []
    const controllerWithBusyQueue = new ScheduledRetryController({
      loadRetriesAllowed: async () => 1,
      loadConfig: async () => ({ id: 'cfg-1', name: 'Nightly', enabled: true }),
      hasNewerRun: async () => false,
      enqueue: () => false,
      setTimer: (fn, ms) => {
        const timer = { fn, ms }
        timers.push(timer)
        return timer
      },
      clearTimer: () => {},
    })

    await controllerWithBusyQueue.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    timers[0].fn()
    await flush()

    // Nothing crashed; the skip is logged by the controller.
    expect(controllerWithBusyQueue.pendingCount).toBe(0)
  })

  test('scheduling a retry marks the failed row scheduled with retry_at', async () => {
    const { controller, scheduled, finalized, now } = harness({ retries: 3 })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })

    expect(scheduled).toHaveLength(1)
    expect(scheduled[0]?.historyId).toBe('h1')
    expect(scheduled[0]?.retryAt.getTime()).toBe(
      now.getTime() + SCHEDULED_RETRY_BACKOFF_MS[0]
    )
    expect(finalized).toHaveLength(0)
  })

  test('exhausted retries finalize the last failed row with webhook + attempt count', async () => {
    const { controller, timers, finalized, enqueued } = harness({ retries: 1 })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    timers[0]!.fn()
    await flush()
    expect(enqueued).toHaveLength(1)
    expect(finalized).toHaveLength(0)

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'retry',
      outcome: failed('h2'),
    })

    expect(finalized).toEqual([
      {
        historyId: 'h2',
        configId: 'cfg-1',
        backupName: 'Nightly',
        errorMessage: 'ssh: connection timed out',
        retryAttempts: 1,
        notify: true,
      },
    ])
  })

  test('non-retryable first failure notifies immediately with retryAttempts 0', async () => {
    const { controller, timers, finalized } = harness({ retries: 3 })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1', { errorMessage: 'Password-only SSH server cannot transfer' }),
    })

    expect(timers).toHaveLength(0)
    expect(finalized).toEqual([
      {
        historyId: 'h1',
        configId: 'cfg-1',
        backupName: 'Nightly',
        errorMessage: 'Password-only SSH server cannot transfer',
        retryAttempts: 0,
        notify: true,
      },
    ])
  })

  test('disabled config alerts; deleted config does not', async () => {
    const configs = new Map<string, RetryConfigRow | null>([
      ['disabled', { id: 'disabled', name: 'Off', enabled: false }],
      ['deleted', null],
    ])
    const { controller, finalized } = harness({ configs })

    await controller.onRunFinished({
      configId: 'disabled',
      name: 'Off',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    await controller.onRunFinished({
      configId: 'deleted',
      name: 'Gone',
      reason: 'schedule',
      outcome: failed('h2'),
    })

    expect(finalized).toHaveLength(1)
    expect(finalized[0]).toMatchObject({
      historyId: 'h1',
      configId: 'disabled',
      retryAttempts: 0,
      notify: true,
    })
  })

  test('cancelled failures never trigger a controller webhook', async () => {
    const { controller, finalized, timers } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1', { errorMessage: 'Cancelled by user' }),
    })

    expect(timers).toHaveLength(0)
    expect(finalized).toHaveLength(0)
  })

  test('newer-run resolution: silent when recovered/exhausted, alerts when unresolved', async () => {
    const retryStates = new Map<string, LookupRetryState>([
      ['resolved', 'recovered'],
      ['unresolved', 'scheduled'],
    ])
    const { controller, finalized } = harness({
      newerRuns: true,
      retryStates,
    })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('resolved'),
    })
    expect(finalized).toHaveLength(0)

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('unresolved'),
    })
    expect(finalized).toHaveLength(1)
    expect(finalized[0]).toMatchObject({
      historyId: 'unresolved',
      notify: true,
    })
  })

  test('fireRetry skipped because config was disabled fires webhook + exhausted', async () => {
    const { controller, timers, enqueued, finalized, configs } = harness()

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    expect(timers).toHaveLength(1)

    configs.set('cfg-1', { id: 'cfg-1', name: 'Nightly', enabled: false })
    timers[0]!.fn()
    await flush()

    expect(enqueued).toHaveLength(0)
    expect(finalized).toHaveLength(1)
    expect(finalized[0]).toMatchObject({
      historyId: 'h1',
      configId: 'cfg-1',
      retryAttempts: 0,
      notify: true,
      forceExhausted: true,
    })
  })

  test('fireRetry skipped by newer run alerts only when the row is unresolved', async () => {
    let newerRun = false
    const retryStates = new Map<string, LookupRetryState>()
    const { controller, timers, finalized } = harness({
      newerRuns: () => newerRun,
      retryStates,
    })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    newerRun = true
    retryStates.set('h1', 'recovered')
    timers[0]!.fn()
    await flush()
    expect(finalized).toHaveLength(0)

    newerRun = false
    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h2'),
    })
    newerRun = true
    retryStates.set('h2', 'scheduled')
    timers[0]!.fn()
    await flush()
    expect(finalized).toHaveLength(1)
    expect(finalized[0]).toMatchObject({
      historyId: 'h2',
      notify: true,
      forceExhausted: true,
    })
  })

  test('fireRetry skipped because enqueue failed fires webhook + exhausted', async () => {
    const { controller, timers, finalized } = harness({
      retries: 1,
      enqueueAllowed: false,
    })

    await controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    timers[0]!.fn()
    await flush()

    expect(finalized).toHaveLength(1)
    expect(finalized[0]).toMatchObject({
      historyId: 'h1',
      notify: true,
      forceExhausted: true,
    })
  })
})

describe('ScheduledRetryController startup resume', () => {
  test('re-arms a future scheduled retry_at for the remaining delay and resumes the chain attempt', async () => {
    const now = new Date('2026-12-12T10:05:00.000Z')
    const retryAt = new Date('2026-12-12T10:15:00.000Z')
    const { controller, timers, enqueued, scheduled, finalized } = harness({
      now,
      persisted: [
        persisted('h2', {
          retryState: 'scheduled',
          retryAt,
          retryAttempts: 1,
          startedAt: new Date('2026-12-12T10:01:00.000Z'),
        }),
      ],
    })

    const summary = await controller.resumePersistedRetries()
    expect(summary).toEqual({ resumed: 1, finalized: 0, exhaustedOlder: 0 })
    expect(timers.map((timer) => timer.ms)).toEqual([
      retryAt.getTime() - now.getTime(),
    ])
    expect(scheduled).toHaveLength(0)
    expect(finalized).toHaveLength(0)
    expect(enqueued).toHaveLength(0)

    timers[0]!.fn()
    await flush()
    expect(enqueued).toEqual([
      {
        configId: 'cfg-1',
        name: 'Nightly',
        reason: 'retry',
        retryAttempt: 2,
        retryTotal: 3,
        retryOfHistoryId: 'h2',
      },
    ])
  })

  test('queues overdue scheduled and pending retries soon with a per-config stagger', async () => {
    const now = new Date('2026-12-12T10:05:00.000Z')
    const configs = new Map<string, RetryConfigRow | null>([
      ['cfg-1', { id: 'cfg-1', name: 'One', enabled: true }],
      ['cfg-2', { id: 'cfg-2', name: 'Two', enabled: true }],
    ])
    const { controller, timers, scheduled, finalized, enqueued } = harness({
      now,
      configs,
      persisted: [
        persisted('old', {
          configId: 'cfg-1',
          retryState: 'scheduled',
          retryAt: new Date('2026-12-12T10:02:00.000Z'),
          startedAt: new Date('2026-12-12T09:50:00.000Z'),
        }),
        persisted('pending', {
          configId: 'cfg-2',
          retryState: 'pending',
          startedAt: new Date('2026-12-12T10:00:00.000Z'),
        }),
      ],
    })

    const summary = await controller.resumePersistedRetries()
    expect(summary).toEqual({ resumed: 2, finalized: 0, exhaustedOlder: 0 })
    expect(timers.map((timer) => timer.ms)).toEqual([
      STARTUP_RETRY_START_DELAY_MS,
      STARTUP_RETRY_START_DELAY_MS + STARTUP_RETRY_STAGGER_MS,
    ])
    expect(scheduled).toEqual([
      {
        historyId: 'old',
        retryAt: new Date(now.getTime() + STARTUP_RETRY_START_DELAY_MS),
      },
      {
        historyId: 'pending',
        retryAt: new Date(
          now.getTime() +
            STARTUP_RETRY_START_DELAY_MS +
            STARTUP_RETRY_STAGGER_MS
        ),
      },
    ])
    expect(finalized).toHaveLength(0)

    timers[0]!.fn()
    await flush()
    expect(enqueued.map((item) => item.retryOfHistoryId)).toEqual(['old'])
    timers[0]!.fn()
    await flush()
    expect(enqueued.map((item) => item.retryOfHistoryId)).toEqual([
      'old',
      'pending',
    ])
  })

  test('resolves disabled, deleted, newer-run, exhausted, expired and non-retryable rows exhausted with one alert each', async () => {
    const now = new Date('2026-12-12T10:05:00.000Z')
    const configs = new Map<string, RetryConfigRow | null>([
      ['disabled', { id: 'disabled', name: 'Off', enabled: false }],
      ['deleted', null],
      ['older-run', { id: 'older-run', name: 'Newer', enabled: true }],
      ['exhausted', { id: 'exhausted', name: 'Spent', enabled: true }],
      ['expired', { id: 'expired', name: 'Old', enabled: true }],
      ['fatal', { id: 'fatal', name: 'Fatal', enabled: true }],
      ['cancelled', { id: 'cancelled', name: 'Cancelled', enabled: true }],
    ])
    const { controller, timers, finalized, logs } = harness({
      now,
      retries: 3,
      configs,
      newerRuns: (configId) => configId === 'older-run',
      persisted: [
        persisted('h-disabled', { configId: 'disabled' }),
        persisted('h-deleted', { configId: 'deleted' }),
        persisted('h-newer', {
          configId: 'older-run',
          startedAt: new Date('2026-12-12T09:00:00.000Z'),
        }),
        persisted('h-spent', {
          configId: 'exhausted',
          retryAttempts: 3,
        }),
        persisted('h-old', {
          configId: 'expired',
          startedAt: new Date('2026-12-10T10:00:00.000Z'),
          endedAt: new Date('2026-12-10T10:01:00.000Z'),
          retryAttempts: 1,
        }),
        persisted('h-fatal', {
          configId: 'fatal',
          errorMessage: 'Password-only SSH server cannot transfer',
        }),
        persisted('h-cancelled', {
          configId: 'cancelled',
          errorMessage: 'Cancelled by user',
        }),
      ],
    })

    const first = await controller.resumePersistedRetries()
    expect(first.finalized).toBe(7)
    expect(timers).toHaveLength(0)
    expect(finalized).toHaveLength(7)
    expect(finalized.map((item) => item.historyId).sort()).toEqual([
      'h-cancelled',
      'h-deleted',
      'h-disabled',
      'h-fatal',
      'h-newer',
      'h-old',
      'h-spent',
    ])
    for (const item of finalized) {
      expect(item.notify).toBe(true)
      expect(item.forceExhausted).toBe(true)
    }
    expect(finalized.find((item) => item.historyId === 'h-spent')?.retryAttempts).toBe(3)
    expect(finalized.find((item) => item.historyId === 'h-old')?.retryAttempts).toBe(1)
    expect(logs.some((line) => line.includes('expired'))).toBe(true)

    // Idempotent: a second call neither re-arms timers nor alerts again.
    const second = await controller.resumePersistedRetries()
    expect(second).toEqual({ resumed: 0, finalized: 0, exhaustedOlder: 0 })
    expect(timers).toHaveLength(0)
    expect(finalized).toHaveLength(7)
  })

  test('newer-run resolution is silent when the row was already recovered', async () => {
    const retryStates = new Map<string, LookupRetryState>([
      ['h1', 'recovered'],
    ])
    const { controller, finalized } = harness({
      newerRuns: true,
      retryStates,
      persisted: [persisted('h1')],
    })

    await controller.resumePersistedRetries()
    expect(finalized).toHaveLength(0)
  })

  test('only the newest active row per config resumes; older active rows are exhausted silently', async () => {
    const configs = new Map<string, RetryConfigRow | null>([
      ['cfg-1', { id: 'cfg-1', name: 'Nightly', enabled: true }],
    ])
    const { controller, timers, finalized, exhaustedRows, scheduled } = harness({
      configs,
      persisted: [
        persisted('h-old', {
          startedAt: new Date('2026-12-12T09:00:00.000Z'),
          retryState: 'scheduled',
          retryAt: new Date('2026-12-12T10:10:00.000Z'),
        }),
        persisted('h-new', {
          startedAt: new Date('2026-12-12T10:00:00.000Z'),
          retryAttempts: 1,
        }),
      ],
    })

    const summary = await controller.resumePersistedRetries()
    expect(summary).toEqual({
      resumed: 1,
      finalized: 0,
      exhaustedOlder: 1,
    })
    expect(exhaustedRows).toEqual(['h-old'])
    expect(finalized).toHaveLength(0)
    expect(scheduled).toEqual([
      {
        historyId: 'h-new',
        retryAt: new Date(
          new Date('2026-12-12T10:05:00.000Z').getTime() +
            STARTUP_RETRY_START_DELAY_MS
        ),
      },
    ])
    expect(timers).toHaveLength(1)
  })

  test('resuming twice does not duplicate timers, enqueues or webhooks', async () => {
    const { controller, timers, finalized, scheduled, enqueued } = harness({
      persisted: [persisted('h1')],
    })

    await controller.resumePersistedRetries()
    await controller.resumePersistedRetries()
    expect(timers).toHaveLength(1)
    expect(scheduled).toHaveLength(1)
    expect(finalized).toHaveLength(0)

    timers[0]!.fn()
    await flush()
    expect(enqueued).toHaveLength(1)
  })

  test('a retry that loses to a queued catch-up/scheduled run yields without alerting', async () => {
    const { controller, timers, finalized, enqueued, logs } = harness({
      queued: true,
      enqueueAllowed: false,
      persisted: [persisted('h1')],
    })

    await controller.resumePersistedRetries()
    timers[0]!.fn()
    await flush()

    expect(enqueued).toHaveLength(0)
    expect(finalized).toHaveLength(0)
    expect(
      logs.some((line) => line.includes('leaving resolution to that run'))
    ).toBe(true)
  })
})

describe('a retry that cannot start', () => {
  async function firstRetryFired(h: ReturnType<typeof harness>) {
    await h.controller.onRunFinished({
      configId: 'cfg-1',
      name: 'Nightly',
      reason: 'schedule',
      outcome: failed('h1'),
    })
    h.timers[0]!.fn()
    await flush()
  }

  test('waits and tries again as the same retry', async () => {
    const h = harness({ retries: 1 })
    await firstRetryFired(h)
    expect(h.enqueued).toHaveLength(1)

    // A restore was running: the queue skipped the run.
    await h.controller.onRunNotStarted('cfg-1')
    expect(h.timers.map((timer) => timer.ms)).toEqual([RETRY_BLOCKED_DELAY_MS])
    expect(h.scheduled.at(-1)).toEqual({
      historyId: 'h1',
      retryAt: new Date(h.now.getTime() + RETRY_BLOCKED_DELAY_MS),
    })
    expect(h.finalized).toHaveLength(0)

    h.timers[0]!.fn()
    await flush()
    expect(h.enqueued.map((item) => item.retryAttempt)).toEqual([1, 1])
  })

  test('gives up after a bounded number of waits and sends the alert', async () => {
    const h = harness({ retries: 1 })
    await firstRetryFired(h)
    for (let i = 0; i < RETRY_BLOCKED_MAX_WAITS; i += 1) {
      await h.controller.onRunNotStarted('cfg-1')
      h.timers[0]!.fn()
      await flush()
    }
    expect(h.finalized).toHaveLength(0)

    await h.controller.onRunNotStarted('cfg-1')
    expect(h.timers).toHaveLength(0)
    expect(h.finalized).toMatchObject([
      { historyId: 'h1', notify: true, forceExhausted: true, retryAttempts: 0 },
    ])
  })

  test('is taken up again when the run it left the chain to never starts', async () => {
    const h = harness({ retries: 1, enqueueAllowed: false, queued: true })
    await firstRetryFired(h)
    expect(h.finalized).toHaveLength(0)

    await h.controller.onRunNotStarted('cfg-1')
    expect(h.timers).toHaveLength(1)
  })

  test('a started run ends the wait, and other skips change nothing', async () => {
    const h = harness({ retries: 1 })
    await firstRetryFired(h)
    h.controller.noteRunStarted('cfg-1', 'retry')
    await h.controller.onRunNotStarted('cfg-1')
    expect(h.timers).toHaveLength(0)
    expect(h.finalized).toHaveLength(0)
  })
})

test('a backup that kills the process is retried up to the limit, then alerts once', async () => {
  const boot = async (retryAttempts: number) => {
    const h = harness({
      retries: 1,
      persisted: [
        persisted('cut', { errorMessage: INTERRUPTED_RUN_MESSAGE, retryAttempts }),
      ],
    })
    await h.controller.resumePersistedRetries()
    for (const timer of [...h.timers]) timer.fn()
    await flush()
    return h
  }

  const first = await boot(0)
  expect(first.enqueued.map((item) => item.retryAttempt)).toEqual([1])
  expect(first.finalized).toHaveLength(0)

  const second = await boot(1)
  expect(second.enqueued).toHaveLength(0)
  expect(second.finalized).toMatchObject([{ historyId: 'cut', notify: true }])
})
