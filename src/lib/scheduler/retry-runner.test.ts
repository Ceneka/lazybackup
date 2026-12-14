import { describe, expect, test } from 'bun:test'
import type { LookupRetryState } from '@/lib/backup/retry-state'
import { SCHEDULED_RETRY_BACKOFF_MS } from './retry-policy'
import {
  ScheduledRetryController,
  type FailedRunOutcome,
  type RetryConfigRow,
  type RetryEnqueueInput,
  type RetryFinalizeInput,
} from './retry-runner'

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

type Timer = { fn: () => void; ms: number }

function harness(over: {
  retries?: number
  configs?: Map<string, RetryConfigRow | null>
  newerRuns?: boolean | (() => boolean)
  retryStates?: Map<string, LookupRetryState>
  enqueueAllowed?: boolean
} = {}) {
  const timers: Timer[] = []
  const enqueued: RetryEnqueueInput[] = []
  const logs: string[] = []
  const scheduled: Array<{ historyId: string; retryAt: Date }> = []
  const finalized: RetryFinalizeInput[] = []
  const retryStates = over.retryStates ?? new Map<string, LookupRetryState>()
  const now = new Date('2026-12-12T10:05:00.000Z')
  const configs =
    over.configs ??
    new Map<string, RetryConfigRow | null>([
      ['cfg-1', { id: 'cfg-1', name: 'Nightly', enabled: true }],
    ])

  const controller = new ScheduledRetryController({
    loadRetriesAllowed: async () => over.retries ?? 3,
    loadConfig: async (id) => configs.get(id),
    hasNewerRun: async () =>
      typeof over.newerRuns === 'function'
        ? over.newerRuns()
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
    retryStates,
    now,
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
