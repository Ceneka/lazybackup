import { describe, expect, test } from 'bun:test'
import {
  postSuccessPingWithRetry,
  SUCCESS_PING_RETRY_DELAYS_MS,
  buildBackupSucceededPayload,
} from './success-ping'

const payload = buildBackupSucceededPayload({ historyId: 'h1', backupName: 'Daily' })

describe('success ping retries', () => {
  test('retries network errors and 5xx up to 3 times with short backoff, then succeeds', async () => {
    const calls: number[] = []
    const delays: number[] = []
    let attempt = 0
    const result = await postSuccessPingWithRetry('https://hc-ping.com/x', payload, {
      fetchImpl: async () => {
        calls.push(1)
        attempt += 1
        if (attempt === 1) throw new Error('getaddrinfo ENOTFOUND hc-ping.com')
        if (attempt === 2) return new Response('bad gateway', { status: 502 })
        return new Response('ok', { status: 200 })
      },
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(3)
    expect(delays).toEqual(SUCCESS_PING_RETRY_DELAYS_MS.slice(0, 2))
  })

  test('stops after 3 retries (4 attempts) and returns the last reason', async () => {
    let calls = 0
    const result = await postSuccessPingWithRetry('https://hc-ping.com/x', payload, {
      fetchImpl: async () => {
        calls += 1
        return new Response('down', { status: 503 })
      },
      sleep: async () => {},
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('HTTP 503')
    expect(calls).toBe(4)
  })

  test('does not retry 4xx or invalid URLs', async () => {
    let calls = 0
    const four = await postSuccessPingWithRetry('https://hc-ping.com/x', payload, {
      fetchImpl: async () => {
        calls += 1
        return new Response('nope', { status: 404 })
      },
      sleep: async () => {},
    })
    expect(four.ok).toBe(false)
    expect(four.error).toContain('HTTP 404')
    expect(calls).toBe(1)

    const invalid = await postSuccessPingWithRetry('not-a-url', payload, {
      sleep: async () => {},
    })
    expect(invalid.ok).toBe(false)
  })
})
