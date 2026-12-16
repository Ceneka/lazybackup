import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { eq, inArray } from 'drizzle-orm'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'

// Real migrated SQLite: the route exercises grouped SQL runs plus the remaining
// dashboard queries, not hand-written stubs. Module mocks are process-wide in
// Bun, so restore the real module in afterAll (see AGENTS.md).
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-dashboard-route-'))
const dbPath = path.join(dir, 'data.db')
const previousDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${dbPath}`

const executedQueries: Array<{ query: string; params: unknown[] }> = []
const client = createClient({ url: `file:${dbPath}` })
const testDb = drizzle(client, {
  schema,
  logger: {
    logQuery(query, params) {
      executedQueries.push({ query, params })
    },
  },
})

mock.module('@/lib/db', () => ({ db: testDb }))
const { runMigration } = await import('@/lib/db/migrate')
const { GET } = await import('@/app/api/dashboard/route')
const { clearTimezoneCache } = await import('@/lib/settings/timezone')
const { dateKeyInTimeZone, zonedDayStart } = await import('@/lib/backup/local-date')
const { buildUpcomingEntry } = await import('@/lib/cron/next')
const { errorSnippet } = await import('@/lib/backup/error-snippet')
const { backupConfigs, backupHistory, gitRepos, s3Profiles, servers, settings } =
  schema

const TZ = 'Asia/Kolkata'
const DAYS = 30
const seedNow = Math.floor(Date.now() / 1000) * 1000
const SECRET_VALUES = [
  'ssh-password-secret-1',
  'PRIVATE-KEY-SECRET-1',
  'ssh-password-secret-2',
  'PRIVATE-KEY-SECRET-2',
  'ACCESS-KEY-ID-SECRET-1',
  'SECRET-ACCESS-KEY-SECRET-1',
  'ACCESS-KEY-ID-SECRET-2',
  'SECRET-ACCESS-KEY-SECRET-2',
  'config-db-password-secret',
  'config-passphrase-secret',
]

function buildDayKeys(now: Date, timeZone: string, days: number): string[] {
  const todayKey = dateKeyInTimeZone(now, timeZone)
  const [todayYear, todayMonth, todayDay] = todayKey.split('-').map(Number)
  const keys: string[] = []
  for (let i = 0; i < days; i++) {
    const d = new Date(
      Date.UTC(todayYear, todayMonth - 1, todayDay - (days - 1 - i))
    )
    keys.push(
      `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
        d.getUTCDate()
      ).padStart(2, '0')}`
    )
  }
  return keys
}

const dayKeys = buildDayKeys(new Date(seedNow), TZ, DAYS)
const since = zonedDayStart(dayKeys[0], TZ)
const dayStart = (index: number) => zonedDayStart(dayKeys[index], TZ)
const at = (index: number, hours: number, minutes = 0) =>
  new Date(dayStart(index).getTime() + (hours * 60 + minutes) * 60 * 1000)

const rowTimes = {
  outside: new Date(since.getTime() - 1000),
  successA: at(27, 0, 5),
  failedA: at(27, 23, 55),
  successB: at(27, 12, 0),
  recoveredFail: at(26, 10, 0),
  running: at(26, 12, 0),
  successC: at(28, 9, 0),
  failedLatest: at(28, 22, 0),
  successLatest: new Date(seedNow - 5 * 60 * 1000),
  recoveredLatest: new Date(seedNow - 60 * 1000),
}

const serverSeeds: Array<typeof servers.$inferInsert> = [
  {
    id: 'srv-src',
    name: 'Prod Source',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    authType: 'key',
    password: 'ssh-password-secret-1',
    privateKey: 'PRIVATE-KEY-SECRET-1',
  },
  {
    id: 'srv-dst',
    name: 'Backup Dest',
    host: '10.0.0.2',
    port: 2222,
    username: 'backup',
    authType: 'password',
    password: 'ssh-password-secret-2',
    privateKey: 'PRIVATE-KEY-SECRET-2',
  },
]

const s3Seeds: Array<typeof s3Profiles.$inferInsert> = [
  {
    id: 's3-src',
    name: 'Source Bucket',
    endpoint: 'https://s3.example.com',
    bucket: ' src-bucket ',
    accessKeyId: 'ACCESS-KEY-ID-SECRET-1',
    secretAccessKey: 'SECRET-ACCESS-KEY-SECRET-1',
  },
  {
    id: 's3-dst',
    name: 'Dest Bucket',
    endpoint: 'https://s3b.example.com',
    bucket: 'dest-bucket',
    accessKeyId: 'ACCESS-KEY-ID-SECRET-2',
    secretAccessKey: 'SECRET-ACCESS-KEY-SECRET-2',
  },
]

const configSeeds: Array<typeof backupConfigs.$inferInsert> = [
  {
    id: 'cfg-1',
    name: 'Nightly App',
    sourceKind: 'server',
    serverId: 'srv-src',
    destinationKind: 'server',
    destinationServerId: 'srv-dst',
    sourceType: 'path',
    sourcePath: '/srv/app',
    destinationPath: '/backups/app',
    schedule: '0 3 * * *',
    enabled: true,
    dbPassword: 'config-db-password-secret',
    instanceBackupPassphrase: 'config-passphrase-secret',
    createdAt: new Date(seedNow - 40 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(seedNow),
  },
  {
    id: 'cfg-2',
    name: 'S3 Copy',
    sourceKind: 's3',
    sourceS3ProfileId: 's3-src',
    destinationKind: 's3',
    destinationS3ProfileId: 's3-dst',
    sourceType: 'path',
    sourcePath: 'source-prefix',
    destinationPath: 'dest-prefix',
    schedule: '30 4 * * *',
    enabled: true,
    createdAt: new Date(seedNow - 40 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(seedNow),
  },
  {
    id: 'cfg-disabled',
    name: 'Disabled',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/off',
    destinationPath: '/backups/off',
    schedule: '0 5 * * *',
    enabled: false,
    createdAt: new Date(seedNow - 40 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(seedNow),
  },
]

const historySeeds: Array<typeof backupHistory.$inferInsert> = [
  {
    id: 'h-outside',
    configId: 'cfg-1',
    status: 'success',
    startTime: rowTimes.outside,
    totalSize: 999999,
    transferredSize: 999999,
  },
  {
    id: 'h-success-a',
    configId: 'cfg-1',
    status: 'success',
    startTime: rowTimes.successA,
    totalSize: 1000,
    transferredSize: 600,
    artifactPath: '/backups/a',
  },
  {
    id: 'h-failed-a',
    configId: 'cfg-1',
    status: 'failed',
    startTime: rowTimes.failedA,
    totalSize: 200,
    transferredSize: 50,
    errorMessage: 'disk   full\nretry failed',
  },
  {
    id: 'h-success-b',
    configId: 'cfg-2',
    status: 'success',
    startTime: rowTimes.successB,
    totalSize: 3000,
    transferredSize: 1200,
    artifactPath: 's3://bucket/b',
  },
  {
    id: 'h-recovered-fail',
    configId: 'cfg-1',
    status: 'failed',
    startTime: rowTimes.recoveredFail,
    totalSize: 500,
    transferredSize: 500,
    errorMessage: 'recovered failure',
    retryState: 'recovered',
  },
  {
    id: 'h-running',
    configId: 'cfg-1',
    status: 'running',
    startTime: rowTimes.running,
  },
  {
    id: 'h-success-c',
    configId: 'cfg-1',
    status: 'success',
    startTime: rowTimes.successC,
    totalSize: 2000,
    transferredSize: 800,
    artifactPath: '/backups/c',
  },
  {
    id: 'h-failed-latest',
    configId: 'cfg-2',
    status: 'failed',
    startTime: rowTimes.failedLatest,
    errorMessage: 'latest   failure\nboom',
  },
  {
    id: 'h-success-latest',
    configId: 'cfg-1',
    status: 'success',
    startTime: rowTimes.successLatest,
    totalSize: 4000,
    transferredSize: 1500,
    artifactPath: '/backups/latest',
    mailboxPending: true,
  },
  {
    id: 'h-recovered-latest',
    configId: 'cfg-1',
    status: 'failed',
    startTime: rowTimes.recoveredLatest,
    errorMessage: 'recovered latest',
    retryState: 'recovered',
  },
]

beforeAll(async () => {
  await runMigration()
  await testDb.insert(servers).values(serverSeeds)
  await testDb.insert(s3Profiles).values(s3Seeds)
  await testDb.insert(gitRepos).values({
    id: 'git-1',
    name: 'Repo',
    url: 'https://example.com/repo.git',
  })
  await testDb.insert(backupConfigs).values(configSeeds)
  await testDb.insert(backupConfigs).values({
    id: 'cfg-copy',
    name: 'Linked Copy',
    sourceKind: 'server',
    serverId: 'srv-src',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/app',
    destinationPath: '/backups/copy',
    schedule: '0 0 * * *',
    enabled: true,
    copyOfConfigId: 'cfg-1',
    createdAt: new Date(seedNow - 40 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(seedNow),
  })
  await testDb.insert(backupHistory).values(historySeeds)
  await testDb.insert(settings).values({
    id: 'setting-timezone',
    key: 'timezone',
    value: TZ,
  })
  clearTimezoneCache()
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDb)
  client.close()
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = previousDatabaseUrl
  clearTimezoneCache()
  await fs.rm(dir, { recursive: true, force: true })
})

function request(query = '?days=30') {
  return new NextRequest(`http://127.0.0.1/api/dashboard${query}`)
}

function referenceDaily(
  rows: Array<{
    status: string
    startTime: Date
    retryState: string | null
  }>,
  keys: string[],
  timeZone: string,
  sinceMs: number
) {
  const byDay: Record<string, { success: number; failed: number; running: number }> =
    {}
  for (const key of keys) byDay[key] = { success: 0, failed: 0, running: 0 }
  for (const row of rows) {
    if (row.retryState === 'recovered') continue
    if (row.startTime.getTime() < sinceMs) continue
    const key = dateKeyInTimeZone(row.startTime, timeZone)
    if (!byDay[key]) continue
    if (
      row.status === 'success' ||
      row.status === 'failed' ||
      row.status === 'running'
    ) {
      byDay[key][row.status] += 1
    }
  }
  return keys.map((date) => ({
    date,
    ...byDay[date],
    total: byDay[date].success + byDay[date].failed + byDay[date].running,
  }))
}

describe('GET /api/dashboard', () => {
  test('returns the same payload as the previous implementation', async () => {
    const res = await GET(request())
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, any>

    expect(Object.keys(body).sort()).toEqual(
      [
        'days',
        'since',
        'servers',
        's3Profiles',
        'gitRepos',
        'backups',
        'enabledBackups',
        'serverList',
        's3ProfileList',
        'backupList',
        'statusCounts',
        'totalRuns',
        'successRate',
        'waitingDelivery',
        'deliveredSuccess',
        'transferredBytes',
        'reportedBackupBytes',
        'avgBackupBytes',
        'daily',
        'recentHistory',
        'lastFailure',
        'lastSuccess',
        'timezone',
        'upcomingBackups',
      ].sort()
    )

    expect(body.days).toBe(DAYS)
    expect(body.since).toBe(since.toISOString())
    expect(body.timezone).toBe(TZ)
    expect(body.servers).toBe(2)
    expect(body.s3Profiles).toBe(2)
    expect(body.gitRepos).toBe(1)
    expect(body.backups).toBe(4)
    expect(body.enabledBackups).toBe(3)

    expect(body.serverList).toEqual([
      { id: 'srv-dst', name: 'Backup Dest', host: '10.0.0.2', port: 2222 },
      { id: 'srv-src', name: 'Prod Source', host: '10.0.0.1', port: 22 },
    ])
    expect(body.s3ProfileList).toEqual([
      {
        id: 's3-dst',
        name: 'Dest Bucket',
        bucket: 'dest-bucket',
        endpoint: 'https://s3b.example.com',
      },
      {
        id: 's3-src',
        name: 'Source Bucket',
        bucket: 'src-bucket',
        endpoint: 'https://s3.example.com',
      },
    ])
    expect(body.backupList).toEqual([
      { id: 'cfg-disabled', name: 'Disabled', enabled: false },
      { id: 'cfg-copy', name: 'Linked Copy', enabled: true },
      { id: 'cfg-1', name: 'Nightly App', enabled: true },
      { id: 'cfg-2', name: 'S3 Copy', enabled: true },
    ])

    expect(body.statusCounts).toEqual({ running: 1, success: 4, failed: 2 })
    expect(body.totalRuns).toBe(7)
    expect(body.successRate).toBe(67)
    expect(body.waitingDelivery).toBe(1)
    expect(body.deliveredSuccess).toBe(3)
    expect(body.transferredBytes).toBe(4100)
    expect(body.reportedBackupBytes).toBe(10000)
    expect(body.avgBackupBytes).toBe(2500)

    // Differential check against the old JS daily bucketing over the raw rows.
    const allRows = await testDb
      .select({
        status: backupHistory.status,
        startTime: backupHistory.startTime,
        retryState: backupHistory.retryState,
      })
      .from(backupHistory)
    expect(body.daily).toEqual(
      referenceDaily(allRows, dayKeys, TZ, since.getTime())
    )
    const day26 = body.daily.find((d: any) => d.date === dayKeys[26])
    expect(day26).toEqual({
      date: dayKeys[26],
      success: 0,
      failed: 0,
      running: 1,
      total: 1,
    })
    const day27 = body.daily.find((d: any) => d.date === dayKeys[27])
    expect(day27).toEqual({
      date: dayKeys[27],
      success: 2,
      failed: 1,
      running: 0,
      total: 3,
    })

    expect(body.recentHistory).toEqual([
      {
        id: 'h-recovered-latest',
        status: 'failed',
        startTime: rowTimes.recoveredLatest.toISOString(),
        errorSnippet: errorSnippet('recovered latest'),
        mailboxPending: false,
        artifactPath: null,
        backupConfig: { name: 'Nightly App', destinationKind: 'server' },
      },
      {
        id: 'h-success-latest',
        status: 'success',
        startTime: rowTimes.successLatest.toISOString(),
        errorSnippet: errorSnippet(null),
        mailboxPending: true,
        artifactPath: '/backups/latest',
        backupConfig: { name: 'Nightly App', destinationKind: 'server' },
      },
      {
        id: 'h-failed-latest',
        status: 'failed',
        startTime: rowTimes.failedLatest.toISOString(),
        errorSnippet: errorSnippet('latest   failure\nboom'),
        mailboxPending: false,
        artifactPath: null,
        backupConfig: { name: 'S3 Copy', destinationKind: 's3' },
      },
      {
        id: 'h-success-c',
        status: 'success',
        startTime: rowTimes.successC.toISOString(),
        errorSnippet: errorSnippet(null),
        mailboxPending: false,
        artifactPath: '/backups/c',
        backupConfig: { name: 'Nightly App', destinationKind: 'server' },
      },
      {
        id: 'h-failed-a',
        status: 'failed',
        startTime: rowTimes.failedA.toISOString(),
        errorSnippet: errorSnippet('disk   full\nretry failed'),
        mailboxPending: false,
        artifactPath: null,
        backupConfig: { name: 'Nightly App', destinationKind: 'server' },
      },
    ])

    expect(body.lastFailure).toEqual({
      id: 'h-failed-latest',
      configId: 'cfg-2',
      configName: 'S3 Copy',
      startTime: rowTimes.failedLatest.toISOString(),
      errorSnippet: errorSnippet('latest   failure\nboom'),
      resolved: false,
      successesSince: 1,
    })
    expect(body.lastSuccess).toEqual({
      id: 'h-success-latest',
      configId: 'cfg-1',
      configName: 'Nightly App',
      startTime: rowTimes.successLatest.toISOString(),
    })

    const expectedUpcoming = [
      buildUpcomingEntry(
        {
          id: 'cfg-1',
          name: 'Nightly App',
          schedule: '0 3 * * *',
          server: { name: 'Prod Source' },
        },
        TZ
      ),
      buildUpcomingEntry(
        { id: 'cfg-2', name: 'S3 Copy', schedule: '30 4 * * *' },
        TZ
      ),
    ]
      .filter((entry) => entry.nextRun)
      .sort((a, b) =>
        a.nextRun && b.nextRun ? a.nextRun.localeCompare(b.nextRun) : 0
      )
      .slice(0, 8)
    expect(body.upcomingBackups).toEqual(expectedUpcoming)
    expect(body.upcomingBackups.map((entry: any) => entry.id).sort()).toEqual([
      'cfg-1',
      'cfg-2',
    ])
    const cfg1Upcoming = body.upcomingBackups.find(
      (entry: any) => entry.id === 'cfg-1'
    )
    expect(cfg1Upcoming.serverName).toBe('Prod Source')
    const cfg2Upcoming = body.upcomingBackups.find(
      (entry: any) => entry.id === 'cfg-2'
    )
    expect(cfg2Upcoming.serverName).toBeNull()
  })

  test('never selects secret columns or returns secret values', async () => {
    executedQueries.length = 0
    clearTimezoneCache()
    const res = await GET(request())
    expect(res.status).toBe(200)
    const body = await res.json()

    const responseText = JSON.stringify(body)
    for (const secret of SECRET_VALUES) {
      expect(responseText).not.toContain(secret)
    }

    expect(executedQueries.length).toBeGreaterThan(0)
    const allSql = executedQueries.map((entry) => entry.query).join('\n').toLowerCase()
    expect(allSql).toContain('"backup_configs"')
    expect(allSql).toContain('"servers"')
    expect(allSql).toContain('"s3_profiles"')
    expect(allSql).not.toContain('select *')
    expect(allSql).not.toContain('.*')
    for (const column of [
      'password',
      'private_key',
      'private_key_content',
      'secret_access_key',
      'access_key_id',
      'db_password',
      'instance_backup_passphrase',
    ]) {
      expect(allSql).not.toContain(column)
    }
    const allParams = JSON.stringify(executedQueries.map((entry) => entry.params))
    for (const secret of SECRET_VALUES) {
      expect(allParams).not.toContain(secret)
    }
  })

  test('daily SQL buckets match JS app-timezone bucketing across timezones and DST', async () => {
    // Seed rows on both sides of calendar-day boundaries across a full year,
    // including 23 h / 25 h DST days in New York.
    const nyKeys = buildDayKeys(new Date(seedNow), 'America/New_York', 365)
    const boundaryRows: Array<typeof backupHistory.$inferInsert> = []
    for (let i = 0; i < nyKeys.length; i += 31) {
      const start = zonedDayStart(nyKeys[i], 'America/New_York')
      boundaryRows.push(
        {
          id: `h-boundary-${i}-before`,
          configId: 'cfg-1',
          status: i % 2 === 0 ? 'failed' : 'success',
          startTime: new Date(start.getTime() - 1000),
          totalSize: 1,
          transferredSize: 1,
        },
        {
          id: `h-boundary-${i}-at`,
          configId: 'cfg-1',
          status: 'success',
          startTime: start,
          totalSize: 1,
          transferredSize: 1,
        }
      )
    }
    for (let i = 1; i < nyKeys.length; i++) {
      const prev = zonedDayStart(nyKeys[i - 1], 'America/New_York').getTime()
      const cur = zonedDayStart(nyKeys[i], 'America/New_York').getTime()
      if (cur - prev !== 24 * 60 * 60 * 1000) {
        boundaryRows.push(
          {
            id: `h-dst-${i}-before`,
            configId: 'cfg-1',
            status: 'failed',
            startTime: new Date(cur - 1000),
          },
          {
            id: `h-dst-${i}-at`,
            configId: 'cfg-1',
            status: 'success',
            startTime: new Date(cur),
          }
        )
      }
    }
    await testDb.insert(backupHistory).values(boundaryRows)
    try {
      const allRows = await testDb
        .select({
          status: backupHistory.status,
          startTime: backupHistory.startTime,
          retryState: backupHistory.retryState,
        })
        .from(backupHistory)

      for (const timeZone of [
        'UTC',
        'Asia/Kolkata',
        'America/New_York',
        'Pacific/Chatham',
      ]) {
        await testDb
          .update(settings)
          .set({ value: timeZone })
          .where(eq(settings.key, 'timezone'))
        clearTimezoneCache()

        const res = await GET(request('?days=365'))
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
          timezone: string
          since: string
          daily: ReturnType<typeof referenceDaily>
        }
        expect(body.timezone).toBe(timeZone)
        expect(body.daily).toHaveLength(365)
        expect(body.daily).toEqual(
          referenceDaily(
            allRows,
            body.daily.map((day) => day.date),
            timeZone,
            new Date(body.since).getTime()
          )
        )
      }
    } finally {
      await testDb
        .delete(backupHistory)
        .where(
          inArray(
            backupHistory.id,
            boundaryRows.map((row) => row.id as string)
          )
        )
      await testDb
        .update(settings)
        .set({ value: TZ })
        .where(eq(settings.key, 'timezone'))
      clearTimezoneCache()
    }
  })
})
