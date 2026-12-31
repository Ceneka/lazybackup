import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { NextRequest } from 'next/server'

type Write = { kind: 'insert' | 'update' | 'delete'; values?: unknown }
const writes: Write[] = []

mock.module('@/lib/db', () => ({
  db: {
    query: {
      settings: {
        findFirst: async () => null,
      },
    },
    select: () => ({ from: async () => [] }),
    insert: () => ({
      values: async (values: unknown) => {
        writes.push({ kind: 'insert', values })
      },
    }),
    update: () => ({
      set: (values: unknown) => ({
        where: async () => {
          writes.push({ kind: 'update', values })
        },
      }),
    }),
    delete: () => ({
      where: async () => {
        writes.push({ kind: 'delete' })
      },
    }),
  },
}))

const { POST } = await import('@/app/api/settings/route')

function request(body: unknown) {
  return new NextRequest('http://127.0.0.1/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  writes.length = 0
})

afterAll(async () => {
  mock.restore()
  const freshDb = await import(`../../../lib/db/index.ts?real=${Date.now()}`)
  mock.module('@/lib/db', () => freshDb)
})

describe('POST /api/settings webhook validation', () => {
  test('rejects javascript: webhook URLs without writing', async () => {
    const response = await POST(
      request({ key: 'failureWebhookUrl', value: 'javascript:alert(1)' })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('failureWebhookUrl'),
    })
    expect(writes).toHaveLength(0)
  })

  test('rejects data: and relative webhook URLs without writing', async () => {
    for (const value of ['data:text/html,<script>x</script>', '/relative/hook', 'not a url']) {
      const response = await POST(request({ key: 'failureWebhookUrl', value }))
      expect(response.status).toBe(400)
    }
    expect(writes).toHaveLength(0)
  })

  test('rejects unsupported webhook methods without writing', async () => {
    for (const key of ['failureWebhookMethod', 'successPingMethod']) {
      const response = await POST(request({ key, value: 'DELETE' }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining(key),
      })
    }
    expect(writes).toHaveLength(0)
  })

  test('rejects a batch when any value is invalid and writes nothing', async () => {
    const response = await POST(
      request({
        settings: {
          failureWebhookMethod: 'GET',
          successPingUrl: 'javascript:alert(1)',
        },
      })
    )

    expect(response.status).toBe(400)
    expect(writes).toHaveLength(0)
  })

  test('accepts http(s) URLs, including tag templates', async () => {
    const response = await POST(
      request({
        settings: {
          failureWebhookUrl:
            'https://kuma.example.com/api/push/TOKEN?status=down&msg={{errorMessage}}',
          failureWebhookMethod: 'GET',
          successPingUrl: 'http://127.0.0.1:8080/ping',
          successPingMethod: 'POST',
        },
      })
    )

    expect(response.status).toBe(200)
    expect(writes).toHaveLength(4)
  })

  test('still rejects an invalid timezone', async () => {
    const response = await POST(request({ key: 'timezone', value: 'Not/AZone' }))

    expect(response.status).toBe(400)
    expect(writes).toHaveLength(0)
  })

  test('accepts only true/false for the missed-run catch-up toggle', async () => {
    for (const value of ['yes', '1', 'on', '']) {
      const response = await POST(
        request({ key: 'runMissedBackupsAfterStartup', value })
      )
      expect(response.status).toBe(400)
    }
    expect(writes).toHaveLength(0)

    for (const value of ['true', 'false']) {
      const response = await POST(
        request({ key: 'runMissedBackupsAfterStartup', value })
      )
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(2)
  })

  test('accepts only true/false for the overdue alert toggle', async () => {
    for (const value of ['yes', '1', 'on', '']) {
      const response = await POST(
        request({ key: 'overdueAlertsEnabled', value })
      )
      expect(response.status).toBe(400)
    }
    expect(writes).toHaveLength(0)

    for (const value of ['true', 'false']) {
      const response = await POST(
        request({ key: 'overdueAlertsEnabled', value })
      )
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(2)
  })

  test('validates the history retention settings', async () => {
    for (const [key, value] of [
      ['historyRetentionDays', '-1'],
      ['historyRetentionDays', 'abc'],
      ['historyRetentionDays', '1.5'],
      ['historyRetentionDays', '3651'],
      ['historyKeepPerBackup', '-5'],
      ['historyKeepPerBackup', '100001'],
    ] as const) {
      const response = await POST(request({ key, value }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining(key),
      })
    }
    expect(writes).toHaveLength(0)

    for (const [key, value] of [
      ['historyRetentionDays', '0'],
      ['historyRetentionDays', '30'],
      ['historyRetentionDays', ''],
      ['historyKeepPerBackup', '0'],
      ['historyKeepPerBackup', '50'],
    ] as const) {
      const response = await POST(request({ key, value }))
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(5)
  })

  test('validates the dedup verification interval settings', async () => {
    for (const [key, value] of [
      ['dedupVerifyIntervalDays', '-1'],
      ['dedupVerifyIntervalDays', 'abc'],
      ['dedupVerifyIntervalDays', '1.5'],
      ['dedupVerifyIntervalDays', '366'],
      ['dedupDeepVerifyIntervalDays', '-5'],
      ['dedupDeepVerifyIntervalDays', '366'],
    ] as const) {
      const response = await POST(request({ key, value }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining(key),
      })
    }
    expect(writes).toHaveLength(0)

    for (const [key, value] of [
      ['dedupVerifyIntervalDays', '0'],
      ['dedupVerifyIntervalDays', '7'],
      ['dedupVerifyIntervalDays', '365'],
      ['dedupVerifyIntervalDays', ''],
      ['dedupDeepVerifyIntervalDays', '0'],
      ['dedupDeepVerifyIntervalDays', '30'],
    ] as const) {
      const response = await POST(request({ key, value }))
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(6)
  })

  test('validates maxConcurrentRuns as an integer from 1 to 20', async () => {
    for (const value of ['0', '21', '3.5', '-1', 'abc', '']) {
      const response = await POST(request({ key: 'maxConcurrentRuns', value }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining('maxConcurrentRuns'),
      })
    }
    expect(writes).toHaveLength(0)

    for (const value of ['1', '3', '20']) {
      const response = await POST(request({ key: 'maxConcurrentRuns', value }))
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(3)
  })

  test('validates scheduledRunRetries as an integer from 0 to 3', async () => {
    for (const value of ['-1', '4', '1.5', 'many', '']) {
      const response = await POST(request({ key: 'scheduledRunRetries', value }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining('scheduledRunRetries'),
      })
    }
    expect(writes).toHaveLength(0)

    for (const value of ['0', '1', '3']) {
      const response = await POST(request({ key: 'scheduledRunRetries', value }))
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(3)
  })

  test('rejects a batch with an invalid queue setting and writes nothing', async () => {
    const response = await POST(
      request({
        settings: {
          maxConcurrentRuns: '2',
          scheduledRunRetries: '9',
        },
      })
    )

    expect(response.status).toBe(400)
    expect(writes).toHaveLength(0)
  })
})

describe('POST /api/settings alert settings validation', () => {
  test('validates publicUrl as an http(s) origin only', async () => {
    for (const value of [
      'backup.example.com',
      'ftp://backup.example.com',
      'https://backup.example.com/path',
      'https://backup.example.com/?x=1',
      'https://user:pass@backup.example.com',
    ]) {
      const response = await POST(request({ key: 'publicUrl', value }))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        error: expect.stringContaining('publicUrl'),
      })
    }
    expect(writes).toHaveLength(0)
    for (const value of ['', 'https://backup.example.com', 'http://192.168.1.5:8080']) {
      const response = await POST(request({ key: 'publicUrl', value }))
      expect(response.status).toBe(201)
    }
    expect(writes).toHaveLength(3)
  })

  test('validates instanceName and the warning toggle', async () => {
    expect((await POST(request({ key: 'instanceName', value: 'x'.repeat(81) }))).status).toBe(400)
    expect((await POST(request({ key: 'instanceName', value: 'bad\nname' }))).status).toBe(400)
    expect((await POST(request({ key: 'instanceName', value: 'Home server' }))).status).toBe(201)
    for (const value of ['yes', '1', 'on', '']) {
      expect((await POST(request({ key: 'failureWebhookWarnings', value }))).status).toBe(400)
    }
    for (const value of ['true', 'false']) {
      expect((await POST(request({ key: 'failureWebhookWarnings', value }))).status).toBe(201)
    }
  })
})
