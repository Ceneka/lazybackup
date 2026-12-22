import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'

// Real migrated SQLite: the route exercises auth + the gathered snapshot, not
// hand-written stubs. Module mocks are process-wide in Bun, so restore the real
// module in afterAll (see AGENTS.md).
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-metrics-route-'))
const dbPath = path.join(dir, 'data.db')
const previousDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${dbPath}`

const client = createClient({ url: `file:${dbPath}` })
const testDb = drizzle(client, { schema })

mock.module('@/lib/db', () => ({ db: testDb }))
const { runMigration } = await import('@/lib/db/migrate')
const { GET } = await import('@/app/api/metrics/route')
const { clearBackupStorageStatsCache } = await import(
  '@/lib/backup/storage-stats'
)
const { APP_VERSION } = await import('@/lib/app-version')
const { backupConfigs, backupHistory, restoreRuns, verifyRuns } = schema

const DAY = 24 * 60 * 60 * 1000
const now = Date.now()

beforeAll(async () => {
  await runMigration()
  clearBackupStorageStatsCache()
  await testDb.insert(backupConfigs).values([
    {
      id: 'cfg-ok',
      name: 'Nightly "prod"',
      sourceType: 'path',
      sourcePath: '/srv/app',
      destinationPath: '/backups/app',
      schedule: '0 * * * *',
      enabled: true,
      createdAt: new Date(now - 10 * DAY),
      updatedAt: new Date(now),
    },
    {
      id: 'cfg-overdue',
      name: 'Weekly DB',
      sourceType: 'database',
      sourcePath: 'app',
      destinationPath: '/backups/db',
      schedule: '0 * * * *',
      enabled: true,
      createdAt: new Date(now - 10 * DAY),
      updatedAt: new Date(now),
    },
    {
      id: 'cfg-running',
      name: 'Running job',
      sourceType: 'path',
      sourcePath: '/srv/files',
      destinationPath: '/backups/files',
      schedule: '0 * * * *',
      enabled: true,
      createdAt: new Date(now - 10 * DAY),
      updatedAt: new Date(now),
    },
  ])

  await testDb.insert(backupHistory).values([
    {
      id: 'h-ok-success',
      configId: 'cfg-ok',
      status: 'success',
      startTime: new Date(now - 10 * 60 * 1000),
      endTime: new Date(now - 9 * 60 * 1000),
      totalSize: 2048,
    },
    {
      id: 'h-ok-failed',
      configId: 'cfg-ok',
      status: 'failed',
      startTime: new Date(now - 2 * DAY),
      endTime: new Date(now - 2 * DAY + 60 * 1000),
      errorMessage: 'old failure',
    },
    {
      id: 'h-overdue-failed',
      configId: 'cfg-overdue',
      status: 'failed',
      startTime: new Date(now - 5 * DAY),
      endTime: new Date(now - 5 * DAY + 60 * 1000),
      totalSize: 4096,
    },
    {
      id: 'h-running',
      configId: 'cfg-running',
      status: 'running',
      startTime: new Date(now - 60 * 1000),
    },
    {
      id: 'h-running-finished',
      configId: 'cfg-running',
      status: 'success',
      startTime: new Date(now - 5 * DAY),
      endTime: new Date(now - 5 * DAY + 30 * 1000),
      totalSize: 512,
    },
  ])

  await testDb.insert(restoreRuns).values({
    id: 'restore-ok',
    historyId: 'h-ok-success',
    configId: 'cfg-ok',
    sourceType: 'path',
    targetSummary: JSON.stringify({ hostKind: 'local' }),
    startTime: new Date(now - 3 * DAY),
    endTime: new Date(now - 3 * DAY + 1000),
    status: 'success',
    triggeredBy: 'session',
  })

  await testDb.insert(verifyRuns).values([
    {
      id: 'verify-problem',
      configId: 'cfg-ok',
      kind: 'verify',
      readData: false,
      startTime: new Date(now - 4 * DAY),
      endTime: new Date(now - 4 * DAY + 1000),
      status: 'problems',
    },
    {
      id: 'verify-ok-old',
      configId: 'cfg-overdue',
      kind: 'verify',
      readData: true,
      startTime: new Date(now - 2 * DAY),
      endTime: new Date(now - 2 * DAY + 1000),
      status: 'ok',
    },
  ])
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDb)
  client.close()
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = previousDatabaseUrl
  clearBackupStorageStatsCache()
  const { clearUpdateCheckCache } = await import('@/lib/version/check-update')
  clearUpdateCheckCache()
  await fs.rm(dir, { recursive: true, force: true })
})

function request() {
  return new NextRequest('http://127.0.0.1/api/metrics')
}

describe('GET /api/metrics', () => {
  test('returns Prometheus text with backup gauges and counters', async () => {
    const res = await GET(request())
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe(
      'text/plain; version=0.0.4; charset=utf-8'
    )
    expect(res.headers.get('cache-control')).toBe('no-store')

    const body = await res.text()
    expect(body).toContain(`lazybackup_info{version="${APP_VERSION}"} 1`)
    expect(body).toContain(
      'lazybackup_backup_enabled{backup_id="cfg-ok",backup_name="Nightly \\"prod\\""} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_last_run_success{backup_id="cfg-ok",backup_name="Nightly \\"prod\\""} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_last_size_bytes{backup_id="cfg-ok",backup_name="Nightly \\"prod\\""} 2048'
    )
    expect(body).toContain(
      'lazybackup_backup_runs_total{backup_id="cfg-ok",backup_name="Nightly \\"prod\\"",status="success"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_runs_total{backup_id="cfg-ok",backup_name="Nightly \\"prod\\"",status="failed"} 1'
    )

    // Last failed ended 5 days ago on an hourly schedule: overdue.
    expect(body).toContain(
      'lazybackup_backup_overdue{backup_id="cfg-overdue",backup_name="Weekly DB"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_last_run_success{backup_id="cfg-overdue",backup_name="Weekly DB"} 0'
    )

    // In-progress run: running=1, no outcome series, not overdue.
    expect(body).toContain(
      'lazybackup_backup_running{backup_id="cfg-running",backup_name="Running job"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_overdue{backup_id="cfg-running",backup_name="Running job"} 0'
    )
    expect(body).not.toContain(
      'lazybackup_backup_last_run_success{backup_id="cfg-running"'
    )

    // Storage is only exposed once the cache has warmed; this test never walks.
    expect(body).not.toContain('lazybackup_storage_bytes')

    // Restore confidence is a global gauge from the restore_runs history.
    expect(body).toContain(
      `lazybackup_last_restore_success_timestamp_seconds ${Math.floor(
        (now - 3 * DAY) / 1000
      )}`
    )
    // Dedup verification gauges.
    expect(body).toContain('lazybackup_dedup_verify_problems 1')
    expect(body).toContain(
      `lazybackup_last_verify_success_timestamp_seconds ${Math.floor(
        (now - 2 * DAY + 1000) / 1000
      )}`
    )
  })

  test('update/security gauges are cold-safe and come from the cached check', async () => {
    const { clearUpdateCheckCache, getAppUpdateInfo, GITHUB_RELEASES_LATEST_URL } =
      await import('@/lib/version/check-update')
    const { SECURITY_ADVISORIES_URL } = await import('@/lib/version/advisories')

    clearUpdateCheckCache()
    const cold = await (await GET(request())).text()
    expect(cold).not.toContain('lazybackup_update_available')
    expect(cold).not.toContain('lazybackup_security_advisories_affecting')

    const fetcher = async (url: string | URL) =>
      String(url) === GITHUB_RELEASES_LATEST_URL
        ? new Response(
            JSON.stringify({
              tag_name: 'v99.0.0',
              html_url: 'https://example.com/release',
              prerelease: false,
            })
          )
        : new Response(
            JSON.stringify({
              advisories: [
                {
                  id: 'LB-TEST-1',
                  severity: 'high',
                  summary: 'Test advisory',
                  affected: '<99.0.0',
                  fixed: '99.0.0',
                  url: 'https://example.com/advisory',
                },
              ],
            })
          )

    await getAppUpdateInfo({
      fetch: fetcher as typeof fetch,
      current: APP_VERSION,
      now: Date.now(),
    })

    const warm = await (await GET(request())).text()
    expect(warm).toContain('lazybackup_update_available 1')
    expect(warm).toContain('lazybackup_security_advisories_affecting 1')
    clearUpdateCheckCache()
  })
})
