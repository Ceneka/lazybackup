import { describe, expect, test } from 'bun:test'
import {
  allEnabledInstanceBackupsOnThisHost,
  collectSameMachineCopyParents,
  collectSingleRestorePointParents,
  keepsMultipleRestorePoints,
  type StatusLocationConfig,
} from './copy-location'

function config(over: Partial<StatusLocationConfig> = {}): StatusLocationConfig {
  return {
    id: 'cfg-1',
    name: 'Backup',
    enabled: true,
    sourceKind: 'local',
    sourceType: 'path',
    serverId: null,
    sourcePath: '/data',
    destinationKind: 'local',
    destinationServerId: null,
    destinationS3ProfileId: null,
    destinationPeerId: null,
    destinationPath: '/backups/data',
    copyOfConfigId: null,
    enableVersioning: false,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMinKeep: 5,
    deleteExtraneous: false,
    ...over,
  }
}

const servers = new Map([
  ['srv-a', { host: 'host.example', port: 22, username: 'root' }],
  ['srv-a2', { host: 'HOST.EXAMPLE', port: 22, username: 'backup' }],
  ['srv-b', { host: 'host.example', port: 2222, username: 'root' }],
  ['srv-c', { host: 'other.example', port: 22, username: 'root' }],
])

const localSameHost = (path: string) => !path.startsWith('/mnt/nfs')

describe('keepsMultipleRestorePoints', () => {
  test('versioning keeps older copies', () => {
    expect(keepsMultipleRestorePoints(config({ enableVersioning: true }))).toBe(true)
  })

  test('instance archives get a new timestamped file each run', () => {
    expect(
      keepsMultipleRestorePoints(
        config({ sourceType: 'lazybackup_instance', sourceKind: 'local' })
      )
    ).toBe(true)
  })

  test('a plain folder of dated dumps with file retention keeps older points', () => {
    const dumps = config({ enableFileRetention: true })
    expect(keepsMultipleRestorePoints(dumps)).toBe(true)
    // Archives of a folder reuse one name, so only the newest survives.
    expect(keepsMultipleRestorePoints({ ...dumps, enableDedup: true })).toBe(false)
    expect(keepsMultipleRestorePoints({ ...dumps, enableEncryption: true })).toBe(false)
  })

  test('file retention does not keep fixed-name archives', () => {
    for (const sourceType of ['docker_volume', 'database', 'git_repo']) {
      expect(
        keepsMultipleRestorePoints(
          config({
            sourceType: sourceType as StatusLocationConfig['sourceType'],
            enableVersioning: false,
            enableFileRetention: true,
            retentionMaxAge: 30,
            retentionMinKeep: 5,
          })
        )
      ).toBe(false)
    }
  })

  test('peer rows only count as versioned when the stored flag is on', () => {
    const peer = config({
      destinationKind: 'peer',
      destinationPeerId: 'peer-1',
      enableVersioning: false,
    })
    expect(keepsMultipleRestorePoints(peer)).toBe(false)
    expect(
      keepsMultipleRestorePoints({ ...peer, enableVersioning: true })
    ).toBe(true)
  })
})

describe('collectSingleRestorePointParents', () => {
  test('flags enabled unversioned parents and not disabled/versioned/instance ones', () => {
    const entries = collectSingleRestorePointParents([
      config({ id: 'plain' }),
      config({ id: 'mirror', deleteExtraneous: true }),
      config({ id: 'versioned', enableVersioning: true }),
      config({ id: 'disabled', enabled: false }),
      config({ id: 'instance', sourceType: 'lazybackup_instance' }),
      config({
        id: 'db-retention',
        sourceType: 'database',
        enableFileRetention: true,
        retentionMaxAge: 30,
        retentionMinKeep: 5,
      }),
    ])
    expect(entries).toEqual([
      { id: 'plain', name: 'Backup', deleteExtraneous: false },
      { id: 'mirror', name: 'Backup', deleteExtraneous: true },
      {
        id: 'db-retention',
        name: 'Backup',
        deleteExtraneous: false,
      },
    ])
  })

  test('a versioned enabled linked copy covers its parent', () => {
    const entries = collectSingleRestorePointParents([
      config({ id: 'parent' }),
      config({
        id: 'copy',
        copyOfConfigId: 'parent',
        enableVersioning: true,
        destinationKind: 's3',
        destinationS3ProfileId: 's3-1',
      }),
      config({ id: 'plain-parent' }),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['plain-parent'])
  })

  test('disabled or unversioned copies do not cover the parent', () => {
    const entries = collectSingleRestorePointParents([
      config({ id: 'parent-a' }),
      config({
        id: 'copy-disabled',
        copyOfConfigId: 'parent-a',
        enableVersioning: true,
        enabled: false,
      }),
      config({ id: 'parent-b' }),
      config({
        id: 'copy-unversioned',
        copyOfConfigId: 'parent-b',
        enableVersioning: false,
        enableFileRetention: true,
      }),
    ])
    expect(entries.map((entry) => entry.id)).toEqual(['parent-a', 'parent-b'])
  })
})

describe('collectSameMachineCopyParents', () => {
  test('local to local warns unless the destination is a network mount', () => {
    expect(
      collectSameMachineCopyParents(
        [config({ id: 'local' })],
        servers,
        localSameHost
      )
    ).toEqual([{ id: 'local', name: 'Backup' }])
    expect(
      collectSameMachineCopyParents(
        [config({ id: 'nfs', destinationPath: '/mnt/nfs/backup' })],
        servers,
        localSameHost
      )
    ).toEqual([])
  })

  test('a folder mounted from another machine is not a same-machine copy', () => {
    expect(
      collectSameMachineCopyParents(
        [config({ id: 'nas', sourcePath: '/mnt/nfs/photos' })],
        servers,
        localSameHost
      )
    ).toEqual([])
  })

  test('server to the same host warns across server rows, different hosts do not', () => {
    const serverSource = config({
      id: 'same-host',
      sourceKind: 'server',
      serverId: 'srv-a',
      destinationKind: 'server',
      destinationServerId: 'srv-a2',
      sourcePath: '/srv/data',
      destinationPath: '/backups/data',
    })
    expect(
      collectSameMachineCopyParents([serverSource], servers, localSameHost)
    ).toEqual([{ id: 'same-host', name: 'Backup' }])

    for (const dest of ['srv-b', 'srv-c']) {
      expect(
        collectSameMachineCopyParents(
          [
            {
              ...serverSource,
              destinationServerId: dest,
            },
          ],
          servers,
          localSameHost
        )
      ).toEqual([])
    }
  })

  test('local to server/s3/peer is not same-machine', () => {
    const configs = [
      config({
        id: 'to-server',
        destinationKind: 'server',
        destinationServerId: 'srv-a',
        destinationPath: '/backups',
      }),
      config({
        id: 'to-s3',
        destinationKind: 's3',
        destinationS3ProfileId: 's3-1',
      }),
      config({
        id: 'to-peer',
        destinationKind: 'peer',
        destinationPeerId: 'peer-1',
      }),
    ]
    expect(
      collectSameMachineCopyParents(configs, servers, localSameHost)
    ).toEqual([])
  })

  test('an enabled linked copy elsewhere clears the warning', () => {
    const parent = config({ id: 'parent' })
    const toS3 = config({
      id: 'copy-s3',
      copyOfConfigId: 'parent',
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
    })
    expect(
      collectSameMachineCopyParents([parent, toS3], servers, localSameHost)
    ).toEqual([])

    const toServer = config({
      id: 'copy-server',
      copyOfConfigId: 'parent',
      destinationKind: 'server',
      destinationServerId: 'srv-c',
      destinationPath: '/backups',
    })
    expect(
      collectSameMachineCopyParents([parent, toServer], servers, localSameHost)
    ).toEqual([])

    const toNfs = config({
      id: 'copy-nfs',
      copyOfConfigId: 'parent',
      destinationPath: '/mnt/nfs/copy',
    })
    expect(
      collectSameMachineCopyParents([parent, toNfs], servers, localSameHost)
    ).toEqual([])
  })

  test('copies on the same machine or disabled do not clear the warning', () => {
    const parent = config({
      id: 'parent',
      sourceKind: 'server',
      serverId: 'srv-a',
      destinationKind: 'server',
      destinationServerId: 'srv-a2',
      sourcePath: '/srv/data',
      destinationPath: '/backups/data',
    })
    const copies = [
      config({
        id: 'copy-same',
        copyOfConfigId: 'parent',
        destinationKind: 'server',
        destinationServerId: 'srv-a',
        destinationPath: '/backups/copy',
      }),
      config({
        id: 'copy-off',
        copyOfConfigId: 'parent',
        destinationKind: 'server',
        destinationServerId: 'srv-c',
        destinationPath: '/backups/copy',
        enabled: false,
      }),
    ]
    expect(
      collectSameMachineCopyParents([parent, ...copies], servers, localSameHost)
    ).toEqual([{ id: 'parent', name: 'Backup' }])
  })

  test('instance backups are left to their own check', () => {
    expect(
      collectSameMachineCopyParents(
        [
          config({
            id: 'instance',
            sourceType: 'lazybackup_instance',
          }),
        ],
        servers,
        localSameHost
      )
    ).toEqual([])
  })
})

describe('allEnabledInstanceBackupsOnThisHost', () => {
  test('true only when every enabled instance backup is local on this host', () => {
    const local = config({
      id: 'inst',
      sourceType: 'lazybackup_instance',
    })
    expect(allEnabledInstanceBackupsOnThisHost([local], () => true)).toBe(true)
    expect(allEnabledInstanceBackupsOnThisHost([local], () => false)).toBe(false)
    expect(
      allEnabledInstanceBackupsOnThisHost(
        [
          local,
          config({
            id: 'inst-s3',
            sourceType: 'lazybackup_instance',
            destinationKind: 's3',
            destinationS3ProfileId: 's3-1',
          }),
        ],
        () => true
      )
    ).toBe(false)
    expect(
      allEnabledInstanceBackupsOnThisHost(
        [local, config({ id: 'inst-disabled', sourceType: 'lazybackup_instance', enabled: false })],
        () => true
      )
    ).toBe(true)
    expect(allEnabledInstanceBackupsOnThisHost([], () => true)).toBe(false)
  })
})
