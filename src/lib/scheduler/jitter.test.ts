import { describe, expect, test } from 'bun:test'
import {
  MAX_SCHEDULED_JITTER_MS,
  hashConfigId,
  scheduledJitterMs,
  waitScheduledJitter,
} from './jitter'

describe('scheduledJitterMs', () => {
  test('is deterministic for the same config id', () => {
    for (const id of ['cfg-1', 'abc', 'a-very-long-config-id-1234567890', '']) {
      expect(scheduledJitterMs(id)).toBe(scheduledJitterMs(id))
      expect(hashConfigId(id)).toBe(hashConfigId(id))
    }
  })

  test('stays within 0–30 s', () => {
    for (let i = 0; i < 500; i += 1) {
      const jitter = scheduledJitterMs(`config-${i}`)
      expect(jitter).toBeGreaterThanOrEqual(0)
      expect(jitter).toBeLessThanOrEqual(MAX_SCHEDULED_JITTER_MS)
      expect(Number.isInteger(jitter)).toBe(true)
    }
  })

  test('spreads different config ids across the window', () => {
    const values = new Set(
      Array.from({ length: 50 }, (_, i) => scheduledJitterMs(`cfg-${i}`))
    )
    expect(values.size).toBeGreaterThan(1)
  })

  test('respects a custom maximum and handles empty ids', () => {
    expect(scheduledJitterMs('cfg-1', 0)).toBe(0)
    expect(scheduledJitterMs('cfg-1', 1_000)).toBeLessThanOrEqual(1_000)
    expect(scheduledJitterMs('', 30_000)).toBe(0)
  })
})

describe('waitScheduledJitter', () => {
  test('waits for the deterministic delay through the injected timer', async () => {
    const waited: number[] = []
    const applied = await waitScheduledJitter('cfg-1', {
      delay: async (ms) => {
        waited.push(ms)
      },
    })

    expect(applied).toBe(scheduledJitterMs('cfg-1'))
    expect(waited).toEqual([applied])
  })

  test('does not wait when the jitter is zero', async () => {
    let calls = 0
    const applied = await waitScheduledJitter('cfg-1', {
      maxMs: 0,
      delay: async () => {
        calls += 1
      },
    })

    expect(applied).toBe(0)
    expect(calls).toBe(0)
  })
})
