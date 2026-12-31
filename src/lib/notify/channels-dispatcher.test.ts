import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'
import { eq } from 'drizzle-orm'

const realDbCopy = { ...realDb }
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-notify-channels-'))
const dbPath = path.join(dir, 'data.db')
const previousDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${dbPath}`
const client = createClient({ url: `file:${dbPath}` })
const database = drizzle(client, { schema })
mock.module('@/lib/db', () => ({ db: database }))
const { runMigration } = await import(`../db/migrate.ts?channels-test=${Date.now()}`)
const {
  NotificationChannelValidationError,
  createNotificationChannel,
  deleteNotificationChannel,
  listNotificationChannels,
  updateNotificationChannel,
} = await import('./channels')
const {
  dispatchNotificationEvent,
  hasNotificationTarget,
  loadNotificationTargets,
} = await import('./dispatcher')
const { resendUndeliveredAlerts } = await import('./alert-outbox')
const { notifyBackupSuccess } = await import('./success-ping')
const { testChannelConfig } = await import('./channel-test')
const { runAlertChecks, runOverdueCheck } = await import('./overdue-alert')
const { buildBackupFailedPayload, withPayloadDefaults } = await import('./failure-webhook')

const START = new Date('2026-08-13T12:00:00.000Z')
const later = (ms: number) => new Date(START.getTime() + ms)
const placeholder = { url: '', method: 'POST' as const, headersRaw: '', bodyTemplate: '' }

async function setSetting(key: string, value: string) {
  await database
    .insert(schema.settings)
    .values({ id: `s-${key}`, key, value, createdAt: START, updatedAt: START })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } })
}

async function insertWebhookChannel(
  id: string,
  events: string[],
  enabled = true
) {
  await database.insert(schema.notificationChannels).values({
    id,
    name: `Channel ${id}`,
    type: 'webhook',
    enabled,
    config: JSON.stringify({
      url: `https://hooks.example.com/${id}`,
      method: 'POST',
      headersRaw: '',
      bodyTemplate: '',
    }),
    events: JSON.stringify(events),
    createdAt: START,
    updatedAt: START,
  })
}

beforeAll(async () => {
  await runMigration()
})

beforeEach(async () => {
  for (const table of [
    schema.alertOutbox,
    schema.notificationChannels,
    schema.backupHistory,
    schema.backupConfigs,
    schema.settings,
  ]) {
    await database.delete(table)
  }
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy)
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = previousDatabaseUrl
  client.close()
  await fs.rm(dir, { recursive: true, force: true })
})

describe('notification channels CRUD', () => {
  test('validates, redacts the email password, keeps it on blank update and clears on null', async () => {
    const created = await createNotificationChannel({
      name: 'Ops email',
      type: 'email',
      enabled: true,
      config: {
        host: 'smtp.example.com',
        port: 587,
        tls: 'starttls',
        user: 'mailer',
        password: 'super-secret-smtp',
        from: 'backup@example.com',
        to: ['ops@example.com'],
      },
      events: ['backup.failed', 'restore.failed'],
    })
    expect(created.config).toMatchObject({
      host: 'smtp.example.com',
      port: 587,
      tls: 'starttls',
      from: 'backup@example.com',
      to: ['ops@example.com'],
      hasPassword: true,
    })
    expect(created.hasPassword).toBe(true)
    expect(created).not.toHaveProperty('password')
    expect(JSON.stringify(created)).not.toContain('super-secret-smtp')
    expect(created.events).toEqual(['backup.failed', 'restore.failed'])

    const kept = await updateNotificationChannel(created.id, {
      config: { host: 'smtp2.example.com', password: '' },
    })
    expect(kept.config.host).toBe('smtp2.example.com')
    expect(kept.hasPassword).toBe(true)
    const stored = await database.query.notificationChannels.findFirst({
      where: eq(schema.notificationChannels.id, created.id),
    })
    expect(stored?.config).toContain('super-secret-smtp')

    const cleared = await updateNotificationChannel(created.id, {
      config: { password: null },
    })
    expect(cleared.hasPassword).toBe(false)
    expect((await listNotificationChannels()).length).toBe(1)
    expect(await deleteNotificationChannel(created.id)).toBe(true)
    expect(await deleteNotificationChannel(created.id)).toBe(false)
    expect(await listNotificationChannels()).toEqual([])
  })

  test('webhook channel responses can be redacted for Bearer callers on create and update', async () => {
    const input = {
      name: 'Secret hook',
      type: 'webhook',
      config: {
        url: 'https://hooks.example.com/bot-secret-token?token=query-secret',
        method: 'POST',
        headersRaw: 'Authorization: Bearer header-secret',
        bodyTemplate: '{"token":"body-secret"}',
      },
    }
    const created = await createNotificationChannel(input, { redactWebhookSecrets: true })
    expect(JSON.stringify(created)).not.toMatch(/bot-secret-token|query-secret|header-secret|body-secret/)
    const updated = await updateNotificationChannel(
      created.id,
      { enabled: false },
      { redactWebhookSecrets: true }
    )
    expect(JSON.stringify(updated)).not.toMatch(/bot-secret-token|query-secret|header-secret|body-secret/)
    expect(updated.config).toMatchObject({
      url: 'https://hooks.example.com',
      headersRaw: '***',
      bodyTemplate: '***',
    })
  })

  test('rejects invalid webhook URLs, unknown events and bad SMTP shapes', async () => {
    await expect(
      createNotificationChannel({
        name: 'Bad webhook',
        type: 'webhook',
        config: { url: 'javascript:alert(1)' },
      })
    ).rejects.toBeInstanceOf(NotificationChannelValidationError)
    await expect(
      createNotificationChannel({
        name: 'Bad event',
        type: 'webhook',
        config: { url: 'https://hooks.example.com/x' },
        events: ['not.an.event' as never],
      })
    ).rejects.toThrow()
    await expect(
      createNotificationChannel({
        name: 'Bad email',
        type: 'email',
        config: { host: 'smtp.example.com', port: 0, tls: 'starttls', from: 'bad', to: [] },
      })
    ).rejects.toBeInstanceOf(NotificationChannelValidationError)
  })
})

describe('target selection', () => {
  test('main webhook + subscribed enabled channels; warnings off for main by default', async () => {
    await setSetting('failureWebhookUrl', 'https://hooks.example.com/main')
    await setSetting('failureWebhookMethod', 'POST')
    await insertWebhookChannel('ch-fail', ['backup.failed'])
    await insertWebhookChannel('ch-off', ['backup.failed'], false)
    await insertWebhookChannel('ch-warn', ['backup.warning'])

    const failed = await loadNotificationTargets('backup.failed')
    expect(failed.map((target) => target.key).sort()).toEqual(['ch-fail', 'main'])

    const warningDefault = await loadNotificationTargets('backup.warning')
    expect(warningDefault.map((target) => target.key)).toEqual(['ch-warn'])

    await setSetting('failureWebhookWarnings', 'true')
    const warningOn = await loadNotificationTargets('backup.warning')
    expect(warningOn.map((target) => target.key).sort()).toEqual(['ch-warn', 'main'])
  })

  test('hasNotificationTarget is true with only a channel subscribed; false without any target', async () => {
    await insertWebhookChannel('ch-only', ['backup.failed'])
    expect(await hasNotificationTarget('backup.failed')).toBe(true)
    expect(await hasNotificationTarget('backup.warning')).toBe(false)
    await setSetting('failureWebhookUrl', 'https://hooks.example.com/main')
    expect(await hasNotificationTarget('backup.warning')).toBe(false)
    await setSetting('failureWebhookWarnings', 'true')
    expect(await hasNotificationTarget('backup.warning')).toBe(true)
    await setSetting('failureWebhookUrl', '')
    await database.delete(schema.notificationChannels)
    expect(await hasNotificationTarget('backup.failed')).toBe(false)
  })
})

describe('dispatcher and outbox', () => {
  test('one failing target never blocks another and each target gets its own outbox row', async () => {
    const called: string[] = []
    const targets = [
      {
        key: 'main',
        kind: 'main' as const,
        config: placeholder,
        send: async () => {
          called.push('main')
          return { ok: false, error: 'main down' }
        },
      },
      {
        key: 'ch-ok',
        kind: 'webhook' as const,
        config: placeholder,
        send: async () => {
          called.push('ch-ok')
          return { ok: true }
        },
      },
      {
        key: 'ch-bad',
        kind: 'email' as const,
        config: placeholder,
        send: async () => {
          called.push('ch-bad')
          return { ok: false, error: 'smtp down' }
        },
      },
    ]
    const result = await dispatchNotificationEvent(
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'boom' }),
      { targets, skipEnrich: true, database, now: () => START }
    )
    expect(called.sort()).toEqual(['ch-bad', 'ch-ok', 'main'])
    expect(result).toMatchObject({ configured: true, ok: true, sent: 1, failed: 2 })
    const rows = await database.select().from(schema.alertOutbox)
    expect(rows.map((row) => row.id).sort()).toEqual([
      'backup.failed:h1',
      'backup.failed:h1:ch-bad',
    ])
    expect(rows.find((row) => row.id === 'backup.failed:h1:ch-bad')?.lastError).toBe('smtp down')
    expect(rows.find((row) => row.id === 'backup.failed:h1')?.lastError).toBe('main down')
  })

  test('resend delivers per-channel rows and legacy main rows written by older versions', async () => {
    await dispatchNotificationEvent(
      buildBackupFailedPayload({ historyId: 'h1', errorMessage: 'boom' }),
      {
        skipEnrich: true,
        database,
        now: () => START,
        targets: [
          {
            key: 'ch-bad',
            kind: 'email',
            config: placeholder,
            send: async () => ({ ok: false, error: 'smtp down' }),
          },
        ],
      }
    )
    // Legacy row from an older version: no channel suffix and no context fields.
    await database.insert(schema.alertOutbox).values({
      id: 'backup.failed:old1',
      payload: JSON.stringify({ event: 'backup.failed', backupName: 'Old', configId: null, historyId: 'old1', errorMessage: 'old', endedAt: START.toISOString() }),
      attempts: 1,
      createdAt: START,
      nextAttemptAt: later(1000),
    })
    const delivered: string[] = []
    const recorded: string[] = []
    const enriched: string[] = []
    const result = await resendUndeliveredAlerts({
      database,
      now: later(10 * 60 * 1000),
      loadWebhook: async () => ({
        url: 'https://hooks.example.com/main',
        method: 'POST',
        headersRaw: '',
        bodyTemplate: '',
      }),
      loadChannel: async (id) =>
        id === 'ch-bad'
          ? {
              enabled: true,
              type: 'email',
              config: JSON.stringify({
                host: 'smtp.example.com',
                port: 587,
                tls: 'starttls',
                from: 'backup@example.com',
                to: ['ops@example.com'],
              }),
            }
          : null,
      enrich: async (payload) => {
        enriched.push(payload.historyId)
        return { ...payload, serverName: 'box' }
      },
      send: async (cfg, payload) => {
        delivered.push(`${cfg.url || 'email'}:${payload.historyId}`)
        return { ok: true }
      },
      recordChannel: async (id) => {
        recorded.push(id)
      },
    })
    expect(result).toEqual({ sent: 2, failed: 0, dropped: 0 })
    expect(delivered.sort()).toEqual(['email:h1', 'https://hooks.example.com/main:old1'])
    expect(recorded).toEqual(['ch-bad'])
    expect(enriched.sort()).toEqual(['h1', 'old1'])
    expect(await database.select().from(schema.alertOutbox)).toEqual([])
  })

  test('a dead channel cannot push another target out of the outbox or starve it', async () => {
    const mainPayload = {
      event: 'backup.failed',
      backupName: 'Main',
      configId: null,
      historyId: 'main',
      errorMessage: 'boom',
      endedAt: START.toISOString(),
    }
    await database.insert(schema.alertOutbox).values({
      id: 'backup.failed:main',
      payload: JSON.stringify(mainPayload),
      attempts: 0,
      createdAt: START,
      nextAttemptAt: START,
    })
    // 205 queued alerts for one dead channel, newer than the main row.
    for (let i = 0; i < 205; i += 1) {
      const historyId = `dead-${i}`
      await database.insert(schema.alertOutbox).values({
        id: `backup.failed:${historyId}:ch-dead`,
        payload: JSON.stringify({ ...mainPayload, historyId }),
        attempts: 0,
        createdAt: later(1000 + i),
        nextAttemptAt: START,
      })
    }
    const delivered: string[] = []
    const result = await resendUndeliveredAlerts({
      database,
      now: later(60 * 60 * 1000),
      loadWebhook: async () => ({
        url: 'https://hooks.example.com/main',
        method: 'POST',
        headersRaw: '',
        bodyTemplate: '',
      }),
      loadChannel: async (id) =>
        id === 'ch-dead'
          ? {
              enabled: true,
              type: 'email',
              config: JSON.stringify({
                host: 'smtp.example.com',
                port: 587,
                tls: 'starttls',
                from: 'backup@example.com',
                to: ['ops@example.com'],
              }),
            }
          : null,
      enrich: async (payload) => payload,
      send: async (_cfg, payload) => {
        if (payload.historyId === 'main') {
          delivered.push(payload.historyId)
          return { ok: true }
        }
        return { ok: false, error: 'dead channel' }
      },
      recordChannel: async () => {},
    })
    expect(delivered).toEqual(['main'])
    expect(result.sent).toBe(1)
    const rows = await database.select().from(schema.alertOutbox)
    expect(rows.some((row) => row.id === 'backup.failed:main')).toBe(false)
    expect(rows.length).toBeLessThanOrEqual(200)
  })

  test('a dead channel backlog does not starve other targets in one pass', async () => {
    const mainPayload = {
      event: 'backup.failed',
      backupName: 'Main',
      configId: null,
      historyId: 'main',
      errorMessage: 'boom',
      endedAt: START.toISOString(),
    }
    for (let i = 0; i < 20; i += 1) {
      const historyId = `dead-${i}`
      await database.insert(schema.alertOutbox).values({
        id: `backup.failed:${historyId}:ch-dead`,
        payload: JSON.stringify({ ...mainPayload, historyId }),
        attempts: 0,
        createdAt: later(i),
        nextAttemptAt: START,
      })
    }
    await database.insert(schema.alertOutbox).values({
      id: 'backup.failed:main',
      payload: JSON.stringify(mainPayload),
      attempts: 0,
      createdAt: later(1000),
      nextAttemptAt: START,
    })
    const delivered: string[] = []
    const result = await resendUndeliveredAlerts({
      database,
      now: later(60 * 60 * 1000),
      loadWebhook: async () => ({
        url: 'https://hooks.example.com/main',
        method: 'POST',
        headersRaw: '',
        bodyTemplate: '',
      }),
      loadChannel: async (id) =>
        id === 'ch-dead'
          ? {
              enabled: true,
              type: 'email',
              config: JSON.stringify({
                host: 'smtp.example.com',
                port: 587,
                tls: 'starttls',
                from: 'backup@example.com',
                to: ['ops@example.com'],
              }),
            }
          : null,
      enrich: async (payload) => payload,
      send: async (_cfg, payload) => {
        if (payload.historyId === 'main') {
          delivered.push(payload.historyId)
          return { ok: true }
        }
        return { ok: false, error: 'dead channel' }
      },
      recordChannel: async () => {},
    })
    expect(delivered).toEqual(['main'])
    expect(result.sent).toBe(1)
  })
})

describe('backup.warning and per-backup success ping', () => {
  test('pings global + per-backup URLs and sends backup.warning only after delivery with context', async () => {
    await setSetting('successPingUrl', 'https://ping.example.com/global')
    await setSetting('successPingMethod', 'GET')
    await setSetting('publicUrl', 'https://lb.example.com')
    await setSetting('instanceName', 'Home')
    await database.insert(schema.backupConfigs).values({
      id: 'cfg1',
      name: 'Daily files',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/srv/app',
      destinationKind: 'local',
      destinationPath: '/backups/app',
      schedule: '0 2 * * *',
      successPingUrl: 'https://ping.example.com/per-backup',
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
      createdAt: START,
      updatedAt: START,
    })
    await database.insert(schema.backupHistory).values({
      id: 'h1',
      configId: 'cfg1',
      startTime: START,
      endTime: START,
      status: 'success',
      logOutput: 'WARNING: file changed while reading',
      hasWarnings: true,
      mailboxPending: false,
    })
    const pings: string[] = []
    const warnings: Array<Record<string, unknown>> = []
    await notifyBackupSuccess(
      { historyId: 'h1', configId: 'cfg1' },
      {
        postPing: async (cfg) => {
          pings.push(typeof cfg === 'string' ? cfg : cfg.url)
          return { ok: true }
        },
        dispatch: async (payload) => {
          warnings.push(payload as unknown as Record<string, unknown>)
          return { configured: true, ok: true }
        },
      }
    )
    expect(pings).toEqual([
      'https://ping.example.com/global',
      'https://ping.example.com/per-backup',
    ])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatchObject({
      event: 'backup.warning',
      historyId: 'h1',
      configId: 'cfg1',
      backupName: 'Daily files',
      serverName: 'This host',
      source: 'This host: /srv/app',
      destination: 'This host: /backups/app',
      url: 'https://lb.example.com/history/h1',
      instanceName: 'Home',
    })
    expect(String(warnings[0].errorMessage)).toContain('file changed while reading')

    // A Bro run still pending (not delivered) never sends the warning.
    await database
      .update(schema.backupHistory)
      .set({ mailboxPending: true })
      .where(eq(schema.backupHistory.id, 'h1'))
    warnings.length = 0
    await notifyBackupSuccess(
      { historyId: 'h1', configId: 'cfg1' },
      {
        postPing: async () => ({ ok: true }),
        dispatch: async (payload) => {
          warnings.push(payload as unknown as Record<string, unknown>)
          return { configured: true, ok: true }
        },
      }
    )
    expect(warnings).toEqual([])
  })
})

describe('overdue alerts without the main webhook', () => {
  test('runOverdueCheck sends and dedupes when only a channel exists', async () => {
    const sent: Array<Record<string, unknown>> = []
    let saved: Record<string, string> = {}
    const result = await runOverdueCheck({
      loadConfigs: async () => [
        {
          id: 'cfg1',
          name: 'Hourly',
          enabled: true,
          schedule: '0 * * * *',
          createdAt: '2026-08-01T00:00:00.000Z',
          copyOfConfigId: null,
        },
      ],
      loadLatestRuns: async () =>
        new Map([
          [
            'cfg1',
            {
              id: 'h1',
              status: 'success' as const,
              startTime: '2026-08-13T06:00:00.000Z',
              endTime: '2026-08-13T07:00:00.000Z',
            },
          ],
        ]),
      loadState: async () => ({}),
      saveState: async (state) => {
        saved = state
      },
      loadAlertsEnabled: async () => true,
      getTimeZone: async () => 'UTC',
      hasOverdueTargets: async () => true,
      dispatch: async (payload) => {
        sent.push(payload as unknown as Record<string, unknown>)
        return { configured: true, ok: true }
      },
      now: () => START,
      logError: () => {},
    })
    expect(result).toEqual({ alertsSent: 1, alertsFailed: 0, stateChanged: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ event: 'backup.overdue', backupName: 'Hourly' })
    expect(saved).toEqual({ cfg1: '2026-08-13T07:00:00.000Z' })
  })
})

describe('alert check pass order', () => {
  test('overdue check runs before outbox resend so a retried alert is not sent twice', async () => {
    const calls: string[] = []
    await runAlertChecks({
      overdue: async () => {
        calls.push('overdue')
      },
      resend: async () => {
        calls.push('resend')
        return { sent: 0, failed: 0, dropped: 0 }
      },
    })
    expect(calls).toEqual(['overdue', 'resend'])
  })
})

describe('channel send test', () => {
  test('returns the real HTTP reason and scrubs the URL token', async () => {
    const result = await testChannelConfig(
      {
        type: 'webhook',
        config: {
          url: 'https://hooks.example.com/secret-token/path?token=secret-token',
          method: 'POST',
        },
      },
      {
        fetchImpl: async () => new Response('nope', { status: 503 }),
      }
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(502)
      expect(result.error).toContain('HTTP 503')
      expect(result.error).not.toContain('secret-token')
    }
  })
})
