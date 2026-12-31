import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'

const realDbCopy = { ...realDb }
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-status-load-'))
const dbPath = path.join(dir, 'data.db')
const url = `file:${dbPath}`
const storageDir = path.join(dir, 'backups')
const tmpDir = path.join(dir, 'tmp')
await fs.mkdir(storageDir, { recursive: true })
await fs.mkdir(tmpDir, { recursive: true })
const previousEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  BACKUP_STORAGE_PATH: process.env.BACKUP_STORAGE_PATH,
  TMPDIR: process.env.TMPDIR,
  DISABLE_UPDATE_CHECK: process.env.DISABLE_UPDATE_CHECK,
  ALLOW_ARBITRARY_LOCAL_PATHS: process.env.ALLOW_ARBITRARY_LOCAL_PATHS,
}
process.env.DATABASE_URL = url
process.env.BACKUP_STORAGE_PATH = storageDir
process.env.TMPDIR = tmpDir
process.env.DISABLE_UPDATE_CHECK = 'true'
process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true'

const client = createClient({ url })
const testDb = drizzle(client, { schema })
mock.module('@/lib/db', () => ({ db: testDb }))
const { runMigration } = await import('@/lib/db/migrate')
await runMigration({ database: testDb as never, databaseUrl: url })
const { loadOperatorStatus } = await import('./load-status')
const { resetLocalFilesystemCache } = await import('./local-filesystem')

const now = Date.now()
const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000)
const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60 * 1000)

async function setSetting(key: string, value: string) {
  await client.execute({
    sql: `INSERT INTO settings (id, key, value, created_at, updated_at)
          VALUES (?, ?, ?, unixepoch(), unixepoch())
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [`id-${key}`, key, value],
  })
}

async function addServer(id: string, host: string) {
  await testDb.insert(schema.servers).values({
    id,
    name: id,
    host,
    port: 22,
    username: 'backup',
    authType: 'key',
    privateKey: 'dummy',
  })
}

async function addS3Profile(id: string) {
  await testDb.insert(schema.s3Profiles).values({
    id,
    name: id,
    endpoint: 'https://s3.example',
    bucket: 'backups',
    accessKeyId: 'key',
    secretAccessKey: 'secret',
  })
}

async function addConfig(
  id: string,
  name: string,
  over: Partial<typeof schema.backupConfigs.$inferInsert> = {}
) {
  await testDb.insert(schema.backupConfigs).values({
    id,
    name,
    schedule: '0 0 1 1 *',
    sourceKind: 'local',
    sourcePath: `/data/${id}`,
    destinationKind: 'local',
    destinationPath: path.join(storageDir, id),
    sourceType: 'path',
    enabled: true,
    enableVersioning: false,
    enableFileRetention: false,
    createdAt: daysAgo(3),
    ...over,
  })
}

async function addRun(
  id: string,
  configId: string,
  startTime: Date,
  over: Partial<typeof schema.backupHistory.$inferInsert> = {}
) {
  await testDb.insert(schema.backupHistory).values({
    id,
    configId,
    startTime,
    status: 'success',
    ...over,
  })
}

async function addRestore(
  id: string,
  configId: string,
  startTime: Date,
  status: 'success' | 'failed' | 'running' = 'success'
) {
  await testDb.insert(schema.restoreRuns).values({
    id,
    configId,
    sourceType: 'path',
    startTime,
    status,
  })
}

async function addRestoreTest(
  id: string,
  configId: string,
  startTime: Date,
  status: 'ok' | 'failed' | 'unavailable' = 'ok'
) {
  await testDb.insert(schema.verifyRuns).values({
    id,
    configId,
    kind: 'restore_test',
    startTime,
    status,
  })
}

beforeEach(async () => {
  resetLocalFilesystemCache()
  for (const table of [
    schema.backupHistory,
    schema.restoreRuns,
    schema.verifyRuns,
    schema.backupConfigs,
    schema.servers,
    schema.s3Profiles,
    schema.settings,
    schema.ageKeys,
    schema.ageRecoveryRecipients,
    schema.apiTokens,
    schema.notificationChannels,
  ]) {
    await testDb.delete(table)
  }
  await setSetting('appPasswordHash', 'hash')
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy)
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  client.close()
  await fs.rm(dir, { recursive: true, force: true })
})

describe('loadOperatorStatus', () => {
  test('fresh instance with a password and no backups has no new warnings', async () => {
    const payload = await loadOperatorStatus()
    expect(payload.summary.overall).toBe('ok')
    expect(payload.summary.warnCount).toBe(0)
    expect(payload.notifications).toEqual({
      failureWebhookConfigured: false,
      successPingConfigured: false,
    })
    const ids = payload.checks.map((check) => check.id)
    expect(ids).toContain('instance-backup-missing')
    expect(
      payload.checks.find((check) => check.id === 'instance-backup-missing')?.severity
    ).toBe('info')
    for (const id of [
      'webhook-missing',
      'single-restore-point',
      'same-machine-copy',
      'latest-run-failed',
      'restore-untested',
      'restore-partial',
      'restore-tested',
    ]) {
      expect(ids).not.toContain(id)
    }
  })

  test('loads version, location, restore proof, instance and latest-failure checks from the database', async () => {
    await setSetting('successPingUrl', 'https://example.com/ping')
    await addServer('srv-a', 'host1.example')
    await addServer('srv-a2', 'HOST1.example')
    await addServer('srv-b', 'host2.example')
    await addS3Profile('s3-1')

    await addConfig('parent-local', 'Local parent')
    await addConfig('parent-server', 'Server parent', {
      sourceKind: 'server',
      serverId: 'srv-a',
      destinationKind: 'server',
      destinationServerId: 'srv-a2',
      destinationPath: '/backups/server-parent',
      sourcePath: '/srv/data',
    })
    await addConfig('parent-cover', 'Covered parent', {
      sourcePath: '/data/covered',
      destinationPath: path.join(storageDir, 'covered'),
    })
    await addConfig('copy-away', 'Copy away', {
      copyOfConfigId: 'parent-cover',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'copies/away',
      enableVersioning: true,
    })
    await addConfig('copy-oldfail', 'Old failed copy', {
      copyOfConfigId: 'parent-cover',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'copies/oldfail',
      enableVersioning: true,
    })
    await addConfig('copy-recent', 'Recent failed copy', {
      copyOfConfigId: 'parent-cover',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'copies/recent',
      enableVersioning: true,
    })
    await addConfig('peer-api', 'Peer API backup', {
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      destinationPath: 'peer-prefix',
      enableVersioning: false,
    })
    await addConfig('instance-local', 'Instance backup', {
      sourceType: 'lazybackup_instance',
      sourceKind: 'local',
      sourcePath: 'lazybackup-instance',
      destinationPath: path.join(storageDir, 'instance'),
    })
    await addConfig('versioned', 'Versioned', {
      enableVersioning: true,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'versioned',
    })
    await addConfig('retry-failed', 'Retry pending', {
      enableVersioning: true,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'retry',
    })
    await addConfig('recovered-failed', 'Recovered', {
      enableVersioning: true,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'recovered',
    })
    await addConfig('cancelled-failed', 'Cancelled', {
      enableVersioning: true,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'cancelled',
    })
    await addConfig('success-after-fail', 'Success after fail', {
      enableVersioning: true,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'success',
    })

    // Latest failures: old ones show, recent/retry/recovered/cancelled do not.
    await addRun('run-local-fail', 'parent-local', daysAgo(2), {
      status: 'failed',
      errorMessage: 'rsync failed',
    })
    await addRun('run-old-copy-fail', 'copy-oldfail', daysAgo(3), {
      status: 'failed',
      errorMessage: 'peer failed',
    })
    await addRun('run-recent-copy-fail', 'copy-recent', hoursAgo(1), {
      status: 'failed',
      errorMessage: 'peer failed',
    })
    await addRun('run-retry-fail', 'retry-failed', daysAgo(2), {
      status: 'failed',
      errorMessage: 'network',
      retryState: 'scheduled',
    })
    await addRun('run-recovered-fail', 'recovered-failed', daysAgo(2), {
      status: 'failed',
      errorMessage: 'network',
      retryState: 'recovered',
    })
    await addRun('run-cancelled-fail', 'cancelled-failed', daysAgo(2), {
      status: 'failed',
      errorMessage: 'Cancelled by user',
    })
    await addRun('run-success-old-fail', 'success-after-fail', daysAgo(3), {
      status: 'failed',
      errorMessage: 'network',
    })
    await addRun('run-success-new', 'success-after-fail', daysAgo(1), {
      status: 'success',
    })
    await addRun('run-instance-ok', 'instance-local', daysAgo(1), {
      status: 'success',
    })

    // Restore proof: copy-away proves the copy, not parent-cover.
    await addRestore('restore-local', 'parent-local', daysAgo(10))
    await addRestoreTest('test-server', 'parent-server', daysAgo(5))
    await addRestore('restore-copy', 'copy-away', daysAgo(2))
    await addRestore('restore-peer-old', 'peer-api', daysAgo(120))

    const payload = await loadOperatorStatus()
    const checks = payload.checks
    const byId = (id: string) => checks.find((check) => check.id === id)

    expect(payload.notifications).toEqual({
      failureWebhookConfigured: false,
      successPingConfigured: true,
    })
    expect(byId('webhook-missing')?.severity).toBe('info')
    expect(byId('webhook-missing')?.detail).toContain('success ping')

    // One restore point: local/server/peer parents; cover is covered, instance excluded.
    const single = byId('single-restore-point')
    expect(single?.severity).toBe('warn')
    expect(single?.detail).toContain('Local parent')
    expect(single?.detail).toContain('Server parent')
    expect(single?.detail).toContain('Peer API backup')
    expect(single?.detail).not.toContain('Covered parent')
    expect(single?.detail).not.toContain('Instance backup')

    // Same machine: local->local and server->same host across rows; copy-away clears cover.
    const sameMachine = byId('same-machine-copy')
    expect(sameMachine?.severity).toBe('warn')
    expect(sameMachine?.detail).toContain('Local parent')
    expect(sameMachine?.detail).toContain('Server parent')
    expect(sameMachine?.detail).not.toContain('Covered parent')
    expect(sameMachine?.detail).not.toContain('Instance backup')

    // Instance backup landing only here warns instead of ok.
    expect(byId('instance-backup-same-machine')?.severity).toBe('warn')
    expect(byId('instance-backup-ok')).toBeUndefined()

    // Restore proof names the unproven backup and Bro Space limitation.
    const restore = byId('restore-partial')
    expect(restore?.severity).toBe('info')
    expect(restore?.title).toMatch(/^Restore proven for \d+ of \d+ backups$/)
    expect(restore?.detail).toContain('Covered parent')
    expect(restore?.detail).toContain('Peer API backup')
    expect(restore?.detail).toContain('Bro Space')
    expect(restore?.detail).not.toContain('Local parent')
    expect(restore?.detail).not.toContain('Copy away')

    // Latest finished run failed: old failures including a copy; not recent/retry/recovered/cancelled.
    const latestFailed = byId('latest-run-failed')
    expect(latestFailed?.severity).toBe('warn')
    expect(latestFailed?.detail).toContain('Local parent')
    expect(latestFailed?.detail).toContain('Old failed copy')
    expect(latestFailed?.detail).not.toContain('Recent failed copy')
    expect(latestFailed?.detail).not.toContain('Retry pending')
    expect(latestFailed?.detail).not.toContain('Recovered')
    expect(latestFailed?.detail).not.toContain('Cancelled')
    expect(latestFailed?.detail).not.toContain('Success after fail')

    // Turning on the failure webhook clears the alert-channel warning.
    await setSetting('failureWebhookUrl', 'https://example.com/hook')
    const withWebhook = await loadOperatorStatus()
    expect(
      withWebhook.checks.find((check) => check.id === 'webhook-ok')?.severity
    ).toBe('ok')
    expect(withWebhook.checks.some((check) => check.id === 'webhook-missing')).toBe(false)
  })

  test('an enabled channel subscribed to a failure event counts as failure alerts', async () => {
    await addConfig('chan-parent', 'Channel parent')
    await testDb.insert(schema.notificationChannels).values({
      id: 'ch1',
      name: 'Ops email',
      type: 'email',
      enabled: true,
      config: '{}',
      events: JSON.stringify(['backup.failed']),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const payload = await loadOperatorStatus()
    expect(payload.notifications.failureWebhookConfigured).toBe(true)
    expect(payload.checks.find((check) => check.id === 'webhook-ok')).toBeTruthy()
    expect(payload.checks.some((check) => check.id === 'webhook-missing')).toBe(false)

    // A channel subscribed only to backup.warning is not a failure alert target.
    await testDb.delete(schema.notificationChannels)
    await testDb.insert(schema.notificationChannels).values({
      id: 'ch2',
      name: 'Warnings only',
      type: 'email',
      enabled: true,
      config: '{}',
      events: JSON.stringify(['backup.warning']),
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const warnOnly = await loadOperatorStatus()
    expect(warnOnly.notifications.failureWebhookConfigured).toBe(false)
  })
})
