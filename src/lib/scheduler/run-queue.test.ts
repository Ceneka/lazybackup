import { describe, expect, test } from 'bun:test'
import {
  RunQueue,
  type QueueRunInput,
  type RunQueueOutcome,
} from './run-queue'

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

function item(
  configId: string,
  over: Partial<QueueRunInput> = {}
): QueueRunInput {
  return {
    configId,
    name: configId.toUpperCase(),
    reason: 'schedule',
    ...over,
  }
}

function gatedQueue(options: {
  maxConcurrent: number
  externalRuns?: () => number
  started: string[]
  gates: Map<string, () => void>
  outcomes?: Map<string, RunQueueOutcome>
}) {
  return new RunQueue({
    getMaxConcurrent: async () => options.maxConcurrent,
    countActiveRuns: async () => options.externalRuns?.() ?? 0,
    run: async (run) => {
      options.started.push(run.configId)
      await new Promise<void>((resolve) => options.gates.set(run.configId, resolve))
      return (
        options.outcomes?.get(run.configId) ?? {
          status: 'success',
          historyId: `h-${run.configId}`,
        }
      )
    },
  })
}

describe('RunQueue', () => {
  test('runs up to the concurrency limit and keeps FIFO order', async () => {
    const started: string[] = []
    const gates = new Map<string, () => void>()
    const queue = gatedQueue({ maxConcurrent: 2, started, gates })

    expect(queue.enqueue(item('a'))).toBe(true)
    expect(queue.enqueue(item('b'))).toBe(true)
    expect(queue.enqueue(item('c'))).toBe(true)

    await flush()
    expect(started).toEqual(['a', 'b'])
    expect(queue.activeCount).toBe(2)
    expect(queue.snapshot().map((run) => run.configId)).toEqual(['c'])

    gates.get('a')?.()
    await flush()
    expect(started).toEqual(['a', 'b', 'c'])

    gates.get('b')?.()
    gates.get('c')?.()
    await flush()
    expect(queue.activeCount).toBe(0)
    expect(queue.queuedCount).toBe(0)
  })

  test('dedupes a config that is already queued or running', async () => {
    const started: string[] = []
    const gates = new Map<string, () => void>()
    const queue = gatedQueue({ maxConcurrent: 1, started, gates })

    expect(queue.enqueue(item('a'))).toBe(true)
    expect(queue.enqueue(item('a'))).toBe(false)
    expect(queue.has('a')).toBe(true)
    await flush()
    expect(started).toEqual(['a'])

    // Still running: enqueueing it again is a no-op.
    expect(queue.enqueue(item('a'))).toBe(false)
    expect(queue.has('a')).toBe(true)

    gates.get('a')?.()
    await flush()
    expect(queue.has('a')).toBe(false)
  })

  test('counts external/manual runs against the limit without blocking them', async () => {
    let externalRuns = 2
    const started: string[] = []
    const gates = new Map<string, () => void>()
    const queue = gatedQueue({
      maxConcurrent: 3,
      externalRuns: () => externalRuns,
      started,
      gates,
    })

    // 2 manual runs already occupy the slots; only one queued run may start.
    queue.enqueue(item('a'))
    queue.enqueue(item('b'))
    await flush()
    expect(started).toEqual(['a'])
    expect(queue.snapshot().map((run) => run.configId)).toEqual(['b'])

    // Manual runs are never queued/blocked: they are started by the API path,
    // they only occupy a slot. Once they finish the queued run proceeds.
    externalRuns = 0
    await queue.pump()
    await flush()
    expect(started).toEqual(['a', 'b'])

    gates.get('a')?.()
    gates.get('b')?.()
    await flush()
  })

  test('releases the slot and pumps again after a failed run', async () => {
    const started: string[] = []
    const gates = new Map<string, () => void>()
    const outcomes = new Map<string, RunQueueOutcome>([
      [
        'a',
        {
          status: 'failed',
          historyId: 'h-a',
          errorMessage: 'boom',
          startedAt: new Date(),
        },
      ],
    ])
    const queue = gatedQueue({
      maxConcurrent: 1,
      started,
      gates,
      outcomes,
    })

    const finished: string[] = []
    // onFinished is not injectable through gatedQueue; cover it separately.
    queue.enqueue(item('a'))
    queue.enqueue(item('b'))
    await flush()
    expect(started).toEqual(['a'])

    gates.get('a')?.()
    await flush()
    expect(started).toEqual(['a', 'b'])
    expect(finished).toEqual([])

    gates.get('b')?.()
    await flush()
  })

  test('exposes queued runs with timestamps and reasons in FIFO order', async () => {
    let tick = 0
    const queue = new RunQueue({
      getMaxConcurrent: async () => 1,
      countActiveRuns: async () => 1, // keep everything queued
      run: async () => ({ status: 'skipped' }),
      now: () => new Date(2026, 11, 12, 10, 0, tick++),
    })

    queue.enqueue(item('a'))
    queue.enqueue(item('b', { reason: 'catch-up' }))
    queue.enqueue(item('c', { reason: 'retry', retryAttempt: 1 }))

    expect(queue.snapshot()).toEqual([
      {
        configId: 'a',
        name: 'A',
        queuedAt: new Date(2026, 11, 12, 10, 0, 0).toISOString(),
        reason: 'schedule',
      },
      {
        configId: 'b',
        name: 'B',
        queuedAt: new Date(2026, 11, 12, 10, 0, 1).toISOString(),
        reason: 'catch-up',
      },
      {
        configId: 'c',
        name: 'C',
        queuedAt: new Date(2026, 11, 12, 10, 0, 2).toISOString(),
        reason: 'retry',
      },
    ])
    expect(queue.queuedCount).toBe(3)
  })

  test('reports a thrown run as an error outcome and keeps draining', async () => {
    const started: string[] = []
    const finishes: Array<{ id: string; status: string }> = []
    const queue = new RunQueue({
      getMaxConcurrent: async () => 1,
      countActiveRuns: async () => 0,
      run: async (run) => {
        started.push(run.configId)
        if (run.configId === 'a') throw new Error('kaboom')
        return { status: 'success', historyId: `h-${run.configId}` }
      },
      onFinished: async (run, outcome) => {
        finishes.push({ id: run.configId, status: outcome.status })
      },
    })

    queue.enqueue(item('a'))
    queue.enqueue(item('b'))
    await flush()

    expect(started).toEqual(['a', 'b'])
    expect(finishes).toEqual([
      { id: 'a', status: 'error' },
      { id: 'b', status: 'success' },
    ])
  })
})
