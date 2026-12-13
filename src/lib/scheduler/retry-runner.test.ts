import { describe, expect, test } from 'bun:test'
import { SCHEDULED_RETRY_BACKOFF_MS } from './retry-policy'
import {
  ScheduledRetryController,
  type FailedRunOutcome,
  type RetryConfigRow,
  type RetryEnqueueInput,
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
} = {}) {
  const timers: Timer[] = []
  const enqueued: RetryEnqueueInput[] = []
  const logs: string[] = []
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
      enqueued.push(item)
      return true
    },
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

  return { controller, timers, enqueued, logs, configs }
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
    const { controller, timers } = harness()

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
})
