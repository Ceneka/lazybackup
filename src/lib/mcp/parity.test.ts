import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { eq } from 'drizzle-orm'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import * as realDb from '@/lib/db'
import * as schema from '@/lib/db/schema'

const realScheduler = { ...(await import('@/lib/scheduler')) }
const realAssertTransfer = {
  ...(await import('@/lib/backup/assert-transfer-keys')),
}

process.env.NEXT_RUNTIME = 'nodejs'
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-mcp-parity-'))
const previousDatabaseUrl = process.env.DATABASE_URL
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`
const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 })
const testDb = drizzle(client, { schema })
const realDbExports = { ...realDb }

mock.module('@/lib/db', () => ({ db: testDb }))
mock.module('@/lib/scheduler', () => ({
  scheduleBackup: async () => undefined,
  stopBackup: () => undefined,
}))
mock.module('@/lib/backup/assert-transfer-keys', () => ({
  assertTransferServersHaveKeys: async () => undefined,
}))

const { runMigration } = await import('@/lib/db/migrate')
const ops = await import('./operations')
const discovery = await import('./discovery')
const { resetLiveLogForTests } = await import('@/lib/events/run-live-log')
const { generateStoredEd25519KeyPair } = await import('@/lib/ssh/generate-key')
const {
  backupConfigs,
  backupHistory,
  restoreRuns,
  servers,
  s3Profiles,
  gitRepos,
  sshKeys,
  settings,
  auditLog,
} = schema

const ctx = {
  canWrite: true,
  canRemoteExec: true,
  via: 'bearer' as const,
  actor: { tokenName: 'test-agent' },
}
const readOnlyCtx = {
  canWrite: false,
  canRemoteExec: false,
  via: 'bearer' as const,
  actor: { tokenName: 'reader' },
}

function jsonFrom(result: unknown): any {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? []
  return JSON.parse(content[0]?.text ?? 'null')
}

function textFrom(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content ?? []
  return content.map((part) => part.text ?? '').join('\n')
}

function isErrorResult(result: unknown): boolean {
  return Boolean((result as { isError?: boolean }).isError)
}

async function cleanupTables() {
  await testDb.delete(auditLog)
  await testDb.delete(restoreRuns)
  await testDb.delete(backupHistory)
  await testDb.delete(backupConfigs)
  await testDb.delete(servers)
  await testDb.delete(s3Profiles)
  await testDb.delete(gitRepos)
  await testDb.delete(sshKeys)
  await testDb.delete(settings)
}

beforeAll(async () => {
  await runMigration()
})

beforeEach(async () => {
  await cleanupTables()
  resetLiveLogForTests()
})

afterEach(() => {
  resetLiveLogForTests()
})

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports)
  mock.module('@/lib/scheduler', () => realScheduler)
  mock.module('@/lib/backup/assert-transfer-keys', () => realAssertTransfer)
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
  else process.env.DATABASE_URL = previousDatabaseUrl
  client.close()
  await fs.rm(root, { recursive: true, force: true })
})

const now = new Date()

async function seedPathConfig(id = 'cfg-1', overrides: Record<string, unknown> = {}) {
  await testDb.insert(backupConfigs).values({
    id,
    name: 'Config',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/backups/src',
    destinationKind: 'local',
    destinationPath: `/backups/${id}`,
    schedule: '0 2 * * *',
    enabled: false,
    ...overrides,
  } as typeof backupConfigs.$inferInsert)
}

function longLog() {
  return Array.from({ length: 600 }, (_, i) => `line ${String(i).padStart(3, '0')}`).join('\n')
}

describe('MCP update_backup partial merge', () => {
  test('only {name} keeps enableEncryption/enableVersioning/enabled/schedule', async () => {
    await seedPathConfig('cfg-merge', {
      enabled: true,
      enableEncryption: true,
      enableVersioning: true,
      versionsToKeep: 5,
      enableFileRetention: false,
      schedule: '5 4 * * *',
      postBackupCommands: null,
      onFailureCommands: null,
    })

    const result = await ops.updateBackupOp(ctx, 'cfg-merge', { name: 'Only name' })
    expect(isErrorResult(result)).toBe(false)
    const body = jsonFrom(result).updated
    expect(body.name).toBe('Only name')
    expect(body.enabled).toBe(true)
    expect(body.enableEncryption).toBe(true)
    expect(body.enableVersioning).toBe(true)
    expect(body.schedule).toBe('5 4 * * *')

    const row = await testDb.query.backupConfigs.findFirst({
      where: (rows, { eq }) => eq(rows.id, 'cfg-merge'),
    })
    expect(row?.name).toBe('Only name')
    expect(row?.enabled).toBe(true)
    expect(row?.enableEncryption).toBe(true)
    expect(row?.enableVersioning).toBe(true)
    expect(row?.schedule).toBe('5 4 * * *')
  })

  test('create_backup validates referenced server ids like REST POST', async () => {
    const result = await ops.createBackupOp(ctx, {
      name: 'Missing server',
      sourceKind: 'server',
      serverId: 'missing-server',
      sourceType: 'path',
      sourcePath: '/srv/app',
      destinationKind: 'local',
      destinationPath: '/backups/missing-server',
      schedule: '0 2 * * *',
    })
    expect(isErrorResult(result)).toBe(true)
    expect(textFrom(result)).toMatch(/Server not found/i)
    const rows = await testDb.query.backupConfigs.findMany()
    expect(rows).toHaveLength(0)
  })
})

describe('MCP partial updates', () => {
  test('update_server without port keeps the stored port', async () => {
    await testDb.insert(servers).values({
      id: 'srv-upd',
      name: 'Old name',
      host: 'h.example',
      port: 2222,
      username: 'operator',
      authType: 'password',
      password: 'stored-password',
      privateKey: null,
      sshKeyId: null,
      systemKeyPath: null,
      createdAt: now,
      updatedAt: now,
    })

    const result = await ops.updateServerOp(ctx, 'srv-upd', { name: 'Renamed' })
    expect(isErrorResult(result)).toBe(false)
    const updated = jsonFrom(result).updated
    expect(updated.name).toBe('Renamed')
    expect(updated.host).toBe('h.example')
    expect(updated.port).toBe(2222)
    expect(updated.username).toBe('operator')
    expect(updated.authType).toBe('password')
    expect(updated).not.toHaveProperty('password')
    expect(updated.hasPassword).toBe(true)

    const row = await testDb.query.servers.findFirst({
      where: (rows, { eq }) => eq(rows.id, 'srv-upd'),
    })
    expect(row?.port).toBe(2222)
    expect(row?.password).toBe('stored-password')
  })

  test('update_s3_profile keeps region, forcePathStyle, secret and masks access key; old invalid stored bucket does not block', async () => {
    await testDb.insert(s3Profiles).values({
      id: 's3-upd',
      name: 'Old S3',
      endpoint: 'https://s3.amazonaws.com',
      region: 'eu-west-1',
      bucket: 'my-bucket',
      accessKeyId: 'AKIA12345',
      secretAccessKey: 'top-secret-key',
      forcePathStyle: false,
      createdAt: now,
      updatedAt: now,
    })

    const result = await ops.updateS3ProfileOp(ctx, 's3-upd', { name: 'New S3' })
    expect(isErrorResult(result)).toBe(false)
    const updated = jsonFrom(result).updated
    expect(updated.name).toBe('New S3')
    expect(updated.region).toBe('eu-west-1')
    expect(updated.forcePathStyle).toBe(false)
    expect(updated.bucket).toBe('my-bucket')
    expect(updated.accessKeyId).toBe('AKIA…')
    expect(updated.hasSecretAccessKey).toBe(true)
    expect(updated).not.toHaveProperty('secretAccessKey')
    expect(JSON.stringify(result)).not.toContain('top-secret-key')

    const row = await testDb.query.s3Profiles.findFirst({
      where: (rows, { eq }) => eq(rows.id, 's3-upd'),
    })
    expect(row?.secretAccessKey).toBe('top-secret-key')
    expect(row?.region).toBe('eu-west-1')
    expect(row?.forcePathStyle).toBe(false)

    // Legacy invalid stored bucket must not block an unrelated edit.
    await testDb
      .update(s3Profiles)
      .set({ bucket: 'INVALID STORED BUCKET' })
      .where(eq(s3Profiles.id, 's3-upd'))
    const again = await ops.updateS3ProfileOp(ctx, 's3-upd', { name: 'Renamed again' })
    expect(isErrorResult(again)).toBe(false)
    expect(jsonFrom(again).updated.name).toBe('Renamed again')

    // Invalid incoming values still fail, and private endpoints stay blocked.
    const badBucket = await ops.updateS3ProfileOp(ctx, 's3-upd', { bucket: 'Bad Bucket' })
    expect(isErrorResult(badBucket)).toBe(true)
    const privateEndpoint = await ops.updateS3ProfileOp(ctx, 's3-upd', {
      endpoint: 'http://10.1.2.3:9000',
    })
    expect(isErrorResult(privateEndpoint)).toBe(true)
    expect(textFrom(privateEndpoint)).toContain('ALLOW_PRIVATE_S3_ENDPOINTS=true')

    const listed = await ops.getS3ProfileOp(ctx, 's3-upd')
    expect(JSON.stringify(listed)).not.toContain('top-secret-key')
    expect(jsonFrom(listed).accessKeyId).toBe('AKIA…')
  })

  test('update_git_repo keeps omitted sshKeyId and clears explicit null', async () => {
    const { privateKey } = await generateStoredEd25519KeyPair('mcp-parity')
    await testDb.insert(sshKeys).values({
      id: 'key-git',
      name: 'Git key',
      privateKeyContent: privateKey,
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(gitRepos).values({
      id: 'repo-upd',
      name: 'Repo',
      url: 'https://github.com/org/repo.git',
      sshKeyId: 'key-git',
      createdAt: now,
      updatedAt: now,
    })

    const keep = await ops.updateGitRepoOp(ctx, 'repo-upd', { name: 'Renamed repo' })
    expect(isErrorResult(keep)).toBe(false)
    const kept = jsonFrom(keep).updated
    expect(kept.name).toBe('Renamed repo')
    expect(kept.url).toBe('https://github.com/org/repo.git')
    expect(kept.sshKeyId).toBe('key-git')

    const clear = await ops.updateGitRepoOp(ctx, 'repo-upd', { sshKeyId: null })
    expect(isErrorResult(clear)).toBe(false)
    const cleared = jsonFrom(clear).updated
    expect(cleared.sshKeyId).toBeNull()
    expect(cleared.name).toBe('Renamed repo')
  })
})

describe('MCP secrets never leave', () => {
  test('SSH key list/get/install/generate responses omit private key material', async () => {
    const { privateKey, publicKey: _publicKey } =
      await generateStoredEd25519KeyPair('mcp-secret-test')
    const privateKeyBody = privateKey
      .split('\n')
      .find((line) => line.length > 20 && !line.startsWith('-----'))
    expect(privateKeyBody).toBeTruthy()
    await testDb.insert(sshKeys).values({
      id: 'key-secret',
      name: 'Secret key',
      privateKeyContent: privateKey,
      createdAt: now,
      updatedAt: now,
    })

    const listResult = await ops.listSshKeysOp(ctx)
    expect(JSON.stringify(listResult)).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(listResult)).not.toContain(privateKeyBody!)
    const listed = jsonFrom(listResult).storedKeys
    expect(listed[0].hasPrivateKeyContent).toBe(true)
    expect(listed[0]).not.toHaveProperty('privateKeyContent')

    const getResult = await ops.getSshKeyOp(ctx, 'key-secret')
    expect(JSON.stringify(getResult)).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(getResult)).not.toContain(privateKeyBody!)
    expect(jsonFrom(getResult).hasPrivateKeyContent).toBe(true)

    const installResult = await ops.getSshKeyInstallCommandOp(ctx, 'key-secret')
    expect(isErrorResult(installResult)).toBe(false)
    expect(JSON.stringify(installResult)).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(installResult)).not.toContain(privateKeyBody!)
    const install = jsonFrom(installResult)
    expect(install.publicKey).toContain('ssh-ed25519')
    expect(install.installCommand).toContain('authorized_keys')

    const generateResult = await ops.generateSshKeyOp(ctx, { name: 'Generated' })
    expect(isErrorResult(generateResult)).toBe(false)
    expect(JSON.stringify(generateResult)).not.toContain('PRIVATE KEY')
    const generated = jsonFrom(generateResult)
    expect(generated.id).toBeTruthy()
    expect(generated.publicKey).toContain('ssh-ed25519')
    expect(generated).not.toHaveProperty('privateKeyContent')
  })

  test('Git and server list responses omit private keys and passwords', async () => {
    const { privateKey } = await generateStoredEd25519KeyPair('mcp-git-secret')
    await testDb.insert(sshKeys).values({
      id: 'key-list',
      name: 'List key',
      privateKeyContent: privateKey,
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(gitRepos).values({
      id: 'repo-list',
      name: 'Repo list',
      url: 'git@github.com:org/repo.git',
      sshKeyId: 'key-list',
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(servers).values({
      id: 'srv-list',
      name: 'Server list',
      host: 'h.example',
      port: 22,
      username: 'root',
      authType: 'key',
      privateKey,
      password: null,
      sshKeyId: 'key-list',
      systemKeyPath: null,
      createdAt: now,
      updatedAt: now,
    })

    const gitResult = await ops.listGitReposOp(ctx)
    expect(JSON.stringify(gitResult)).not.toContain('PRIVATE KEY')
    expect(jsonFrom(gitResult)[0].url).toBe('git@github.com:org/repo.git')
    const gitGet = await ops.getGitRepoOp(ctx, 'repo-list')
    expect(JSON.stringify(gitGet)).not.toContain('PRIVATE KEY')
    expect(jsonFrom(gitGet).usedByBackups).toEqual([])

    const serversResult = await ops.listServersOp(ctx)
    expect(JSON.stringify(serversResult)).not.toContain('PRIVATE KEY')
    expect(jsonFrom(serversResult)[0]).not.toHaveProperty('privateKey')
    expect(jsonFrom(serversResult)[0].hasPrivateKey).toBe(true)
  })

  test('get_settings uses Bearer redaction for every MCP caller', async () => {
    await testDb.insert(settings).values([
      { id: 's1', key: 'timezone', value: 'UTC' },
      { id: 's2', key: 'failureWebhookUrl', value: 'https://hook.example/secret' },
      { id: 's3', key: 'successPingUrl', value: 'https://ping.example/secret' },
      { id: 's4', key: 'appPasswordHash', value: 'hash' },
      { id: 's5', key: 'sessionSecret', value: 'secret' },
    ])
    const sessionCtx = { ...ctx, via: 'session' as const }
    const result = await ops.getSettingsOp(sessionCtx)
    const body = jsonFrom(result)
    expect(body.timezone).toBe('UTC')
    expect(body).not.toHaveProperty('failureWebhookUrl')
    expect(body).not.toHaveProperty('successPingUrl')
    expect(body).not.toHaveProperty('appPasswordHash')
    expect(body).not.toHaveProperty('sessionSecret')
  })

  test('get_backup_schema exposes every create/update field', async () => {
    const result = await ops.getBackupSchemaOp(ctx)
    const schemaBody = jsonFrom(result)
    expect(schemaBody.type).toBe('object')
    expect(schemaBody.properties.dbPort).toBeTruthy()
    expect(schemaBody.properties.dbPort.anyOf ?? schemaBody.properties.dbPort.type).toBeTruthy()
    expect(schemaBody.properties.restoreTestImage).toBeTruthy()
    expect(schemaBody.properties.bandwidthLimitKbps).toBeTruthy()
    expect(schemaBody.required).toEqual(expect.arrayContaining(['name', 'destinationPath']))
  })
})

describe('MCP history/restore logs', () => {
  test('logs return the tail by default and page with logOffset/logLimit', async () => {
    const log = longLog()
    expect(log.length).toBeGreaterThan(4000)
    await seedPathConfig('cfg-log')
    await testDb.insert(backupHistory).values({
      id: 'h-log',
      configId: 'cfg-log',
      startTime: now,
      endTime: now,
      status: 'success',
      artifactPath: '/backups/cfg-log/tree',
      logOutput: log,
    })

    const trunc = ops.truncateLog(log, 200)
    expect(trunc?.startsWith(`[truncated ${log.length - 200} earlier chars]…\n`)).toBe(true)
    expect(trunc?.endsWith(log.slice(-200))).toBe(true)

    const tail = jsonFrom(await ops.getHistoryOp(ctx, 'h-log', { logLimit: 200 }))
    expect(tail.logOutput).toBe(log.slice(-200))
    expect(tail.logStart).toBe(log.length - 200)
    expect(tail.logTotalChars).toBe(log.length)

    const defaultTail = jsonFrom(await ops.getHistoryOp(ctx, 'h-log'))
    expect(defaultTail.logOutput).toBe(log.slice(-4000))
    expect(defaultTail.logStart).toBe(log.length - 4000)
    expect(defaultTail.logTotalChars).toBe(log.length)

    const head = jsonFrom(
      await ops.getHistoryOp(ctx, 'h-log', { logOffset: 0, logLimit: 50 })
    )
    expect(head.logOutput).toBe(log.slice(0, 50))
    expect(head.logStart).toBe(0)
    expect(head.logTotalChars).toBe(log.length)

    const middle = jsonFrom(
      await ops.getHistoryOp(ctx, 'h-log', { logOffset: 100, logLimit: 60 })
    )
    expect(middle.logOutput).toBe(log.slice(100, 160))
    expect(middle.logStart).toBe(100)
  })

  test('get_history and get_restore serve the live log while running', async () => {
    await seedPathConfig('cfg-live')
    await testDb.insert(backupHistory).values({
      id: 'h-live',
      configId: 'cfg-live',
      startTime: now,
      status: 'running',
    })
    const liveLog = await import('@/lib/events/run-live-log')
    liveLog.beginLiveRun('backup', 'h-live', 'cfg-live')
    liveLog.setLivePhase('backup', 'h-live', 'transferring')
    liveLog.appendLiveLog('backup', 'h-live', 'first line\n')
    liveLog.appendLiveLog('backup', 'h-live', 'last error line')
    const live = jsonFrom(await ops.getHistoryOp(ctx, 'h-live', { logLimit: 100 }))
    expect(live.liveLog).toBe(true)
    expect(live.livePhase).toBe('transferring')
    expect(live.logOutput).toContain('last error line')
    expect(live.logTotalChars).toBe('first line\nlast error line'.length)
    liveLog.clearLiveLog('backup', 'h-live')

    const restoreLog = longLog()
    await testDb.insert(restoreRuns).values({
      id: 'r-log',
      historyId: null,
      configId: 'cfg-live',
      sourceType: 'path',
      targetSummary: JSON.stringify({
        hostKind: 'local',
        serverId: null,
        path: '/srv/app-restore',
        database: null,
        volume: null,
        retargeted: true,
      }),
      startTime: now,
      endTime: now,
      status: 'success',
      triggeredBy: 'session',
      logOutput: restoreLog,
    })
    const restoreTail = jsonFrom(
      await ops.getRestoreOp(ctx, 'r-log', { logLimit: 200 })
    )
    expect(restoreTail.logOutput).toBe(restoreLog.slice(-200))
    expect(restoreTail.logStart).toBe(restoreLog.length - 200)
    expect(restoreTail.logTotalChars).toBe(restoreLog.length)
    expect(restoreTail.target.path).toBe('/srv/app-restore')

    const rHead = jsonFrom(
      await ops.getRestoreOp(ctx, 'r-log', { logOffset: 0, logLimit: 20 })
    )
    expect(rHead.logOutput).toBe(restoreLog.slice(0, 20))
    expect(rHead.logStart).toBe(0)

    await testDb.insert(restoreRuns).values({
      id: 'r-live',
      historyId: null,
      configId: 'cfg-live',
      sourceType: 'path',
      targetSummary: null,
      startTime: now,
      status: 'running',
      triggeredBy: 'mcp',
    })
    liveLog.beginLiveRun('restore', 'r-live', 'cfg-live')
    liveLog.setLivePhase('restore', 'r-live', 'extracting')
    liveLog.appendLiveLog('restore', 'r-live', 'restore error tail')
    const rLive = jsonFrom(await ops.getRestoreOp(ctx, 'r-live', { logLimit: 100 }))
    expect(rLive.liveLog).toBe(true)
    expect(rLive.livePhase).toBe('extracting')
    expect(rLive.logOutput).toContain('restore error tail')
    liveLog.clearLiveLog('restore', 'r-live')

    const listed = jsonFrom(
      await ops.listRestoresOp(ctx, { configId: 'cfg-live', limit: 10 })
    )
    expect(listed.limit).toBe(10)
    expect(listed.restores.length).toBeGreaterThanOrEqual(1)
    for (const restore of listed.restores) {
      expect(restore).not.toHaveProperty('logOutput')
    }
  })

  test('list_history log truncation keeps the tail with a leading marker', async () => {
    const log = longLog()
    await seedPathConfig('cfg-listlog')
    await testDb.insert(backupHistory).values({
      id: 'h-listlog',
      configId: 'cfg-listlog',
      startTime: now,
      endTime: now,
      status: 'success',
      logOutput: log,
    })
    const listed = jsonFrom(await ops.listHistoryOp(ctx, { configId: 'cfg-listlog' }))
    const entry = listed[0]
    expect(entry.logOutput.startsWith(`[truncated ${log.length - 4000} earlier chars]…\n`)).toBe(true)
    expect(entry.logOutput.endsWith(log.slice(-4000))).toBe(true)
  })
})

describe('MCP delete/history/verification contracts', () => {
  test('delete tools refuse without confirm=true', async () => {
    const checks = [
      ops.deleteBackupOp(ctx, 'x', false),
      ops.deleteServerOp(ctx, 'x', false),
      ops.deleteS3ProfileOp(ctx, 'x', false),
      ops.deleteGitRepoOp(ctx, 'x', false),
      ops.deleteSshKeyOp(ctx, 'x', false),
      ops.deleteHistoryOp(ctx, 'x', false),
    ]
    for (const result of await Promise.all(checks)) {
      expect(isErrorResult(result)).toBe(true)
      expect(textFrom(result)).toContain('confirm=true')
    }
  })

  test('read_only tokens are denied on write tools but can read', async () => {
    const denied = await Promise.all([
      ops.createS3ProfileOp(readOnlyCtx, {}),
      ops.updateS3ProfileOp(readOnlyCtx, 'x', {}),
      ops.deleteS3ProfileOp(readOnlyCtx, 'x', true),
      ops.createGitRepoOp(readOnlyCtx, {}),
      ops.updateGitRepoOp(readOnlyCtx, 'x', {}),
      ops.deleteGitRepoOp(readOnlyCtx, 'x', true),
      ops.generateSshKeyOp(readOnlyCtx, {}),
      ops.deleteSshKeyOp(readOnlyCtx, 'x', true),
      ops.deleteHistoryOp(readOnlyCtx, 'x', true),
      ops.updateServerOp(readOnlyCtx, 'x', {}),
      ops.deleteServerOp(readOnlyCtx, 'x', true),
      ops.createServerOp(readOnlyCtx, {}),
      ops.updateBackupOp(readOnlyCtx, 'x', {}),
      ops.deleteBackupOp(readOnlyCtx, 'x', true),
      ops.createBackupOp(readOnlyCtx, {}),
      ops.runMaintenanceOp(readOnlyCtx),
      ops.cancelVerificationOp(readOnlyCtx, 'x'),
    ])
    for (const result of denied) {
      expect(isErrorResult(result)).toBe(true)
      expect(textFrom(result)).toMatch(/read_only/i)
    }

    const read = await ops.listGitReposOp(readOnlyCtx)
    expect(isErrorResult(read)).toBe(false)
    const notFound = await ops.cancelVerificationOp(ctx, 'missing-verify')
    expect(isErrorResult(notFound)).toBe(true)
    expect(textFrom(notFound)).toMatch(/not found/i)
  })

  test('delete is refused while backups/servers still use the resource', async () => {
    await testDb.insert(sshKeys).values({
      id: 'key-use',
      name: 'Used key',
      privateKeyPath: '/nonexistent',
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(servers).values({
      id: 'srv-use',
      name: 'Used server',
      host: 'h.example',
      port: 22,
      username: 'root',
      authType: 'key',
      sshKeyId: 'key-use',
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(s3Profiles).values({
      id: 's3-use',
      name: 'Used S3',
      endpoint: 'https://s3.amazonaws.com',
      region: 'us-east-1',
      bucket: 'used-bucket',
      accessKeyId: 'AKIA12345',
      secretAccessKey: 'secret',
      forcePathStyle: true,
      createdAt: now,
      updatedAt: now,
    })
    await testDb.insert(gitRepos).values({
      id: 'git-use',
      name: 'Used repo',
      url: 'https://github.com/org/repo.git',
      sshKeyId: null,
      createdAt: now,
      updatedAt: now,
    })
    await seedPathConfig('cfg-use', {
      sourceKind: 'server',
      serverId: 'srv-use',
      sourceGitRepoId: 'git-use',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-use',
    })

    const checks = [
      ops.deleteServerOp(ctx, 'srv-use', true),
      ops.deleteS3ProfileOp(ctx, 's3-use', true),
      ops.deleteGitRepoOp(ctx, 'git-use', true),
      ops.deleteSshKeyOp(ctx, 'key-use', true),
    ]
    for (const result of await Promise.all(checks)) {
      expect(isErrorResult(result)).toBe(true)
      expect(textFrom(result)).toMatch(/used by/i)
    }
  })

  test('docker tools accept omitted serverId for this host', async () => {
    // Avoid calling a real Docker daemon: just verify dispatch reaches the
    // local helper instead of failing on a missing server id.
    const result = await discovery.listDockerVolumesOp(ctx, undefined)
    // Either succeeds with {volumes} or returns a Docker-unavailable message;
    // it must not complain about a missing/invalid server.
    if (isErrorResult(result)) {
      expect(textFrom(result)).not.toMatch(/Server not found|missing/i)
    } else {
      expect(Array.isArray(jsonFrom(result).volumes)).toBe(true)
    }
  })
})
