import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'

type Row = Record<string, unknown> | null

let configFixture: Row = null
let historyFixture: Row = null
let extraFindFirstResults: Row[] = []
let findFirstCalls = 0
const updates: Array<Record<string, unknown>> = []
let lastRestoreOptions: Record<string, unknown> | undefined

// Snapshot the real modules mocked below so afterAll can put them back:
// mock.restore() does not undo mock.module(), and later files in a
// non-isolated run (the Alpine CI job) need the real ones.
const realModules: Record<string, Record<string, unknown>> = {
  '@/lib/auth/audit': { ...(await import('@/lib/auth/audit')) },
  '@/lib/backup': { ...(await import('@/lib/backup')) },
  '@/lib/backup/validate': { ...(await import('@/lib/backup/validate')) },
  '@/lib/backup/destination-guard': { ...(await import('@/lib/backup/destination-guard')) },
  '@/lib/backup/assert-transfer-keys': { ...(await import('@/lib/backup/assert-transfer-keys')) },
  '@/lib/scheduler': { ...(await import('@/lib/scheduler')) },
  '@/lib/peer/recall': { ...(await import('@/lib/peer/recall')) },
  '@/lib/peer/delivery-state': { ...(await import('@/lib/peer/delivery-state')) },
  '@/lib/api/history-query': { ...(await import('@/lib/api/history-query')) },
  '@/lib/status/load-status': { ...(await import('@/lib/status/load-status')) },
  '@/lib/ssh/exec-remote': { ...(await import('@/lib/ssh/exec-remote')) },
}

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupConfigs: {
        findFirst: async () => {
          findFirstCalls += 1
          // The first lookup is the config being updated; later ones are
          // linked-copy parent lookups.
          if (findFirstCalls === 1) return configFixture
          return extraFindFirstResults.shift() ?? configFixture
        },
      },
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
    },
    insert: () => ({
      values: async () => undefined,
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        updates.push(values)
        return { where: async () => undefined }
      },
    }),
    select: () => ({
      from: () => ({
        where: async () => [
          { id: 'srv-1' },
          { id: 'parent-1' },
          { id: 'parent-2' },
          { id: 's3p-1' },
          { id: 'git-1' },
        ],
      }),
    }),
  },
}))

mock.module('@/lib/auth/audit', () => ({
  writeAuditLog: async () => undefined,
}))

mock.module('@/lib/backup', () => ({
  executeBackup: async () => undefined,
  restoreDatabaseBackup: async (_id: string, options?: Record<string, unknown>) => {
    lastRestoreOptions = options
    return {}
  },
  restoreDockerVolumeBackup: async () => ({}),
  restoreGitRepoBackup: async () => ({}),
  restorePathBackup: async () => ({}),
}))

mock.module('@/lib/backup/validate', () => ({
  attachLastValidation: (config: unknown) => config,
  validateBackupConfig: async () => ({ ok: true, checks: [] }),
}))

mock.module('@/lib/backup/destination-guard', () => ({
  findExactDestinationConflict: async () => null,
}))

mock.module('@/lib/backup/assert-transfer-keys', () => ({
  assertTransferServersHaveKeys: async () => undefined,
}))

mock.module('@/lib/scheduler', () => ({
  scheduleBackup: async () => undefined,
  stopBackup: () => undefined,
}))

mock.module('@/lib/peer/recall', () => ({
  PeerRecallPendingError: class PeerRecallPendingError extends Error {},
  peerRecallWaitingResponse: (recallId: string) => ({ recallId }),
}))

mock.module('@/lib/peer/delivery-state', () => ({
  deliveryStateForHistoryRow: () => null,
}))

mock.module('@/lib/api/history-query', () => ({
  publicPeerColumns: {},
}))

mock.module('@/lib/status/load-status', () => ({
  loadOperatorStatus: async () => ({}),
}))

mock.module('@/lib/ssh/exec-remote', () => ({
  execRemoteCommand: async () => ({ exitCode: 0 }),
}))

const { createBackupOp, restoreHistoryOp, updateBackupOp } = await import(
  '@/lib/mcp/operations'
)

const ctx = { canWrite: true, canRemoteExec: true } as const

function databaseConfig(overrides: Record<string, unknown> = {}) {
  return {
    name: 'DB backup',
    sourceKind: 'server',
    serverId: 'srv-1',
    destinationKind: 'local',
    destinationPath: '/backups/db',
    sourceType: 'database',
    sourcePath: 'appdb',
    schedule: '0 3 * * *',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbUser: 'postgres',
    dbPassword: '',
    ...overrides,
  }
}

function pathConfig(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Path backup',
    sourceKind: 'server',
    serverId: 'srv-1',
    destinationKind: 'local',
    destinationPath: '/backups/app',
    sourceType: 'path',
    sourcePath: '/srv/app',
    schedule: '0 3 * * *',
    ...overrides,
  }
}

function instanceConfig(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Instance backup',
    sourceKind: 'local',
    destinationKind: 'local',
    destinationPath: '/backups/instance',
    sourceType: 'lazybackup_instance',
    sourcePath: 'ignored',
    schedule: '0 3 * * *',
    instanceBackupPassphrase: '',
    ...overrides,
  }
}

function lastUpdate() {
  const update = updates.at(-1)
  if (!update) throw new Error('no db update was recorded')
  return update
}

beforeEach(() => {
  configFixture = null
  historyFixture = null
  extraFindFirstResults = []
  findFirstCalls = 0
  updates.length = 0
})

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore full copies for later files.
  mock.restore()
  for (const [id, real] of Object.entries(realModules)) mock.module(id, () => real)
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`)
  mock.module('@/lib/db', () => freshDb)
})

describe('updateBackupOp secret preservation', () => {
  test('keeps the stored dbPassword when the update sends a blank value', async () => {
    configFixture = {
      id: 'cfg-1',
      name: 'DB backup',
      sourceKind: 'server',
      serverId: 'srv-1',
      destinationKind: 'local',
      destinationPath: '/backups/db',
      sourceType: 'database',
      sourcePath: 'appdb',
      schedule: '0 3 * * *',
      dbEngine: 'postgres',
      dbClient: 'native',
      dbUser: 'postgres',
      dbPassword: 'secret123',
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    const result = await updateBackupOp(ctx, 'cfg-1', databaseConfig({ dbPassword: '' }))

    expect('isError' in result).toBe(false)
    if ('isError' in result) console.log(JSON.stringify(result))
    expect(updates).toHaveLength(1)
    expect(lastUpdate().dbPassword).toBe('secret123')
    expect(lastUpdate().instanceBackupPassphrase).toBeNull()
  })

  test('keeps the stored dbPassword when the update omits the field', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'database',
      dbPassword: 'secret123',
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }
    const input = databaseConfig()
    delete (input as { dbPassword?: string }).dbPassword

    await updateBackupOp(ctx, 'cfg-1', input)

    expect(lastUpdate().dbPassword).toBe('secret123')
  })

  test('replaces the stored dbPassword with a non-blank value', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'database',
      dbPassword: 'secret123',
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(ctx, 'cfg-1', databaseConfig({ dbPassword: 'newpass' }))

    expect(lastUpdate().dbPassword).toBe('newpass')
  })

  test('clears the dbPassword when switching the engine to sqlite', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'database',
      dbEngine: 'postgres',
      dbPassword: 'secret123',
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(
      ctx,
      'cfg-1',
      databaseConfig({
        sourcePath: '/srv/app.db',
        dbEngine: 'sqlite',
        dbClient: 'native',
        dbUser: '',
        dbPassword: '',
      })
    )

    expect(lastUpdate().dbPassword).toBeNull()
  })

  test('clears the dbPassword when the new source type does not use it', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'database',
      dbPassword: 'secret123',
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(ctx, 'cfg-1', pathConfig())

    expect(lastUpdate().dbPassword).toBeNull()
    expect(lastUpdate().instanceBackupPassphrase).toBeNull()
  })

  test('keeps the stored instance passphrase when the update sends a blank value', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'lazybackup_instance',
      instanceBackupPassphrase: 'correct horse battery',
      dbPassword: null,
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(ctx, 'cfg-1', instanceConfig({ instanceBackupPassphrase: '' }))

    expect(lastUpdate().instanceBackupPassphrase).toBe('correct horse battery')
    expect(lastUpdate().dbPassword).toBeNull()
  })

  test('replaces the stored instance passphrase and clears the dbPassword', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'lazybackup_instance',
      instanceBackupPassphrase: 'correct horse battery',
      dbPassword: 'secret123',
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(
      ctx,
      'cfg-1',
      instanceConfig({ instanceBackupPassphrase: 'new passphrase ok' })
    )

    expect(lastUpdate().instanceBackupPassphrase).toBe('new passphrase ok')
    expect(lastUpdate().dbPassword).toBeNull()
  })

  test('clears the instance passphrase when switching to a path source', async () => {
    configFixture = {
      id: 'cfg-1',
      sourceType: 'lazybackup_instance',
      instanceBackupPassphrase: 'correct horse battery',
      dbPassword: null,
      preBackupCommands: null,
      enabled: false,
    }

    await updateBackupOp(ctx, 'cfg-1', pathConfig())

    expect(lastUpdate().instanceBackupPassphrase).toBeNull()
  })
})

describe('MCP local source permission', () => {
  const noExecCtx = { canWrite: true, canRemoteExec: false } as const

  test('create_backup of a local path outside BACKUP_STORAGE_PATH is denied', async () => {
    const result = await createBackupOp(noExecCtx, {
      name: 'Secrets',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/root/.ssh',
      destinationKind: 'local',
      destinationPath: '/backups/secrets',
      schedule: '0 3 * * *',
    })

    expect('isError' in result).toBe(true)
    if ('isError' in result) {
      expect(result.content[0]?.text).toMatch(/remote_exec/)
    }
  })

  test('create_backup of a local path inside BACKUP_STORAGE_PATH is allowed', async () => {
    const result = await createBackupOp(noExecCtx, {
      name: 'Restored source',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/backups/restored-src',
      destinationKind: 'local',
      destinationPath: '/backups/job',
      schedule: '0 3 * * *',
    })

    expect('isError' in result).toBe(false)
  })

  test('update_backup may edit an existing outside-path config without changing its source', async () => {
    configFixture = {
      ...pathConfig({
        sourceKind: 'local',
        serverId: null,
        sourcePath: '/srv/app',
      }),
      id: 'cfg-local',
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    const result = await updateBackupOp(
      noExecCtx,
      'cfg-local',
      pathConfig({
        sourceKind: 'local',
        serverId: null,
        sourcePath: '/srv/app',
        destinationPath: '/backups/app-2',
      })
    )

    expect('isError' in result).toBe(false)
    expect(updates).toHaveLength(1)
  })

  test('update_backup that moves the source outside storage is denied', async () => {
    configFixture = {
      ...pathConfig(),
      id: 'cfg-local',
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    const result = await updateBackupOp(
      noExecCtx,
      'cfg-local',
      pathConfig({ sourceKind: 'local', serverId: null, sourcePath: '/etc' })
    )

    expect('isError' in result).toBe(true)
    if ('isError' in result) {
      expect(result.content[0]?.text).toMatch(/remote_exec/)
    }
    expect(updates).toHaveLength(0)
  })
})

describe('MCP lifecycle command permission', () => {
  const noExecCtx = { canWrite: true, canRemoteExec: false } as const

  test('create_backup with postBackupCommands is denied', async () => {
    const result = await createBackupOp(
      noExecCtx,
      pathConfig({ postBackupCommands: 'docker restart app' })
    )

    expect('isError' in result).toBe(true)
    if ('isError' in result) {
      expect(result.content[0]?.text).toMatch(/remote_exec/)
    }
  })

  test('create_backup with onFailureCommands is denied', async () => {
    const result = await createBackupOp(
      noExecCtx,
      pathConfig({ onFailureCommands: '/opt/notify.sh' })
    )

    expect('isError' in result).toBe(true)
    if ('isError' in result) {
      expect(result.content[0]?.text).toMatch(/remote_exec/)
    }
  })

  test('update_backup with a new onFailureCommands is denied', async () => {
    configFixture = {
      ...pathConfig(),
      id: 'cfg-1',
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      enabled: false,
    }

    const result = await updateBackupOp(
      noExecCtx,
      'cfg-1',
      pathConfig({ onFailureCommands: '/opt/notify.sh' })
    )

    expect('isError' in result).toBe(true)
    if ('isError' in result) {
      expect(result.content[0]?.text).toMatch(/remote_exec/)
    }
    expect(updates).toHaveLength(0)
  })

  test('a remote_exec token may set both hooks', async () => {
    const result = await createBackupOp(
      ctx,
      pathConfig({
        postBackupCommands: 'docker restart app',
        onFailureCommands: '/opt/notify.sh',
      })
    )

    expect('isError' in result).toBe(false)
  })
})

describe('MCP restore retarget permission', () => {
  const noExecCtx = { canWrite: true, canRemoteExec: false } as const

  test('retargeting a restore is denied; in place is allowed', async () => {
    configFixture = {
      ...pathConfig(),
      id: 'cfg-1',
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }
    historyFixture = {
      id: 'h-1',
      status: 'success',
      artifactPath: '/backups/app/tree',
      configSnapshot: null,
      backupConfig: {
        ...pathConfig(),
        id: 'cfg-1',
      },
    }

    const blocked = await restoreHistoryOp(noExecCtx, 'h-1', true, {
      targetPath: '/srv/other',
    })
    expect('isError' in blocked).toBe(true)
    if ('isError' in blocked) {
      expect(blocked.content[0]?.text).toMatch(/remote_exec/)
    }

    const allowed = await restoreHistoryOp(noExecCtx, 'h-1', true, {
      targetPath: '/srv/app',
    })
    expect('isError' in allowed).toBe(false)
  })

  test('does not force allowRetarget when a database target matches the recorded defaults', async () => {
    lastRestoreOptions = undefined
    configFixture = {
      ...databaseConfig(),
      id: 'cfg-db',
      enabled: false,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      restoreTestImage: null,
    }
    historyFixture = {
      id: 'h-db',
      status: 'success',
      artifactPath: '/backups/db/appdb.sql.gz',
      configSnapshot: JSON.stringify({
        version: 1,
        capturedAt: new Date().toISOString(),
        sourceKind: 'server',
        sourceType: 'database',
        serverId: 'srv-1',
        sourcePath: 'appdb',
        dbEngine: 'postgres',
        dbName: 'appdb',
        destinationKind: 'local',
        destinationPath: '/backups/db',
        copyOfConfigId: 'parent-1',
      }),
      backupConfig: {
        ...databaseConfig(),
        id: 'cfg-db-copy',
        name: 'Copy',
        copyOfConfigId: 'parent-1',
        destinationPath: '/backups/db-copy',
        dbHost: null,
        dbUser: 'postgres',
        dbClient: 'native',
        dbPassword: null,
        enabled: false,
        instanceBackupPassphrase: null,
        preBackupCommands: null,
        postBackupCommands: null,
        onFailureCommands: null,
        restoreTestImage: null,
      },
    }
    const result = await restoreHistoryOp(noExecCtx, 'h-db', true, {
      databaseName: 'appdb',
      databaseTarget: { host: '127.0.0.1' },
    })
    expect('isError' in result).toBe(false)
    expect(lastRestoreOptions?.allowRetarget).toBe(false)
  })
})

describe('updateBackupOp preserveMetadata', () => {
  test('omitted keeps the stored value and partial dedup enable is rejected', async () => {
    configFixture = {
      ...pathConfig(),
      id: 'cfg-meta',
      enabled: true,
      enableEncryption: false,
      enableDedup: false,
      deleteExtraneous: false,
      preserveMetadata: true,
      enableVersioning: false,
      enableFileRetention: false,
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
    }

    const renamed = await updateBackupOp(ctx, 'cfg-meta', pathConfig({ name: 'Renamed' }))
    expect('isError' in renamed).toBe(false)
    // Omitted field is not part of the patch, so the stored value survives.
    expect(lastUpdate()).not.toHaveProperty('preserveMetadata')

    const rejected = await updateBackupOp(ctx, 'cfg-meta', pathConfig({ enableDedup: true }))
    expect('isError' in rejected).toBe(true)
    if ('isError' in rejected) {
      expect(rejected.content[0]?.text).toMatch(/preserveMetadata cannot be combined with deduplicated storage/i)
    }

    const cleared = await updateBackupOp(
      ctx,
      'cfg-meta',
      pathConfig({ enableDedup: true, preserveMetadata: null })
    )
    expect('isError' in cleared).toBe(false)
    expect(lastUpdate().preserveMetadata).toBe(false)
    expect(lastUpdate().enableDedup).toBe(true)
  })
})

describe('updateBackupOp linked copies', () => {
  test('a partial update keeps the stored parent instead of failing on the schedule', async () => {
    configFixture = {
      id: 'copy-1',
      name: 'Offsite copy',
      copyOfConfigId: 'parent-1',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: 'linked-copy',
      destinationKind: 'local',
      destinationPath: '/backups/copy',
      schedule: '0 0 1 1 *',
      enabled: true,
      enableEncryption: false,
      deleteExtraneous: false,
      enableVersioning: false,
      enableFileRetention: false,
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
    }
    // defaultParentLookup() reads the parent row through the same findFirst().
    extraFindFirstResults = [
      {
        id: 'parent-1',
        name: 'Daily web',
        copyOfConfigId: null,
        sourceType: 'path',
        destinationKind: 'local',
        destinationServerId: null,
        destinationS3ProfileId: null,
        destinationPeerId: null,
        destinationPath: '/backups/web',
      },
    ]

    const result = await updateBackupOp(ctx, 'copy-1', {
      name: 'Renamed copy',
      destinationPath: '/backups/copy-2',
    })

    expect('isError' in result).toBe(false)
    expect(updates).toHaveLength(1)
    // copyOfConfigId is not part of the patch (the stored column stays as is).
    expect(lastUpdate()).toMatchObject({
      name: 'Renamed copy',
      destinationPath: '/backups/copy-2',
    })
    expect(lastUpdate()).not.toHaveProperty('copyOfConfigId')
  })

  test('a different copyOfConfigId is still rejected', async () => {
    configFixture = {
      id: 'copy-1',
      copyOfConfigId: 'parent-1',
      sourceType: 'path',
      dbPassword: null,
      instanceBackupPassphrase: null,
      preBackupCommands: null,
      enabled: false,
    }

    const result = await updateBackupOp(ctx, 'copy-1', {
      name: 'Renamed copy',
      destinationPath: '/backups/copy-2',
      copyOfConfigId: 'parent-2',
    })

    expect('isError' in result).toBe(true)
    expect(updates).toHaveLength(0)
  })
})
