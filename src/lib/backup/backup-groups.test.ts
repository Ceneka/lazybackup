import { describe, expect, test } from 'bun:test'
import {
  BACKUP_LIST_PREFERENCES_KEY,
  groupBackups,
  parseBackupGroupBy,
  parseBackupListPreferences,
  parseBackupListView,
  readBackupListPreferences,
  sourceEndpointGroupKey,
  destinationEndpointGroupKey,
  writeBackupListPreferences,
  type GroupableBackup,
} from './backup-groups'

function backup(
  overrides: Partial<GroupableBackup> & { id: string }
): GroupableBackup {
  return {
    name: overrides.id,
    enabled: true,
    sourceKind: 'local',
    destinationKind: 'local',
    ...overrides,
  }
}

function ids(group: { backups: GroupableBackup[] }): string[] {
  return group.backups.map((item) => item.id)
}

describe('backup grouping keys', () => {
  test('uses endpoint ids, not display names', () => {
    const first = backup({
      id: 'a',
      sourceKind: 'server',
      serverId: 'srv-1',
      server: { id: 'srv-1', name: 'Prod' },
    })
    const second = backup({
      id: 'b',
      sourceKind: 'server',
      serverId: 'srv-2',
      server: { id: 'srv-2', name: 'Prod' },
    })

    const groups = groupBackups([second, first], 'source')

    expect(groups.map((group) => group.key)).toEqual([
      'source:server:srv-1',
      'source:server:srv-2',
    ])
    expect(groups.map((group) => group.name)).toEqual(['Prod', 'Prod'])
    expect(groups.map(ids)).toEqual([['a'], ['b']])
  })

  test('destination grouping also keys by endpoint id', () => {
    const first = backup({
      id: 'a',
      destinationKind: 'server',
      destinationServerId: 'dest-1',
      destinationServer: { id: 'dest-1', name: 'NAS' },
    })
    const second = backup({
      id: 'b',
      destinationKind: 'server',
      destinationServerId: 'dest-2',
      destinationServer: { id: 'dest-2', name: 'NAS' },
    })

    const groups = groupBackups([first, second], 'destination')

    expect(groups.map((group) => group.key)).toEqual([
      'destination:server:dest-1',
      'destination:server:dest-2',
    ])
    expect(groups.map(ids)).toEqual([['a'], ['b']])
  })

  test('distinct kinds with the same display name stay separate', () => {
    const local = backup({ id: 'local' })
    const git = backup({
      id: 'git',
      sourceKind: 'git',
      sourceGitRepoId: 'repo-1',
      sourceGitRepo: { id: 'repo-1', name: 'This host' },
    })
    const s3 = backup({
      id: 's3',
      sourceKind: 's3',
      sourceS3ProfileId: 'profile-1',
      sourceS3Profile: { id: 'profile-1', name: 'This host' },
    })

    const groups = groupBackups([local, git, s3], 'source')
    expect(groups.map((group) => group.key)).toEqual([
      'source:git:repo-1',
      'source:local',
      'source:s3:profile-1',
    ])
    expect(sourceEndpointGroupKey(local)).toBe('source:local')
    expect(
      destinationEndpointGroupKey(
        backup({
          id: 'peer',
          destinationKind: 'peer',
          destinationPeerId: 'peer-1',
        })
      )
    ).toBe('destination:peer:peer-1')
  })

  test('empty input returns no groups', () => {
    expect(groupBackups([], 'source')).toEqual([])
    expect(groupBackups([], 'destination')).toEqual([])
  })
})

describe('linked copies when grouping', () => {
  test('a copy joins its parent group and sits right after it', () => {
    const parent = backup({
      id: 'parent',
      sourceKind: 'server',
      serverId: 'srv-a',
      server: { id: 'srv-a', name: 'Alpha' },
    })
    const copy = backup({
      id: 'copy',
      copyOfConfigId: 'parent',
      sourceKind: 'local',
      sourcePath: '/placeholder',
    })
    const other = backup({
      id: 'other',
      sourceKind: 'server',
      serverId: 'srv-a',
      server: { id: 'srv-a', name: 'Alpha' },
    })

    const groups = groupBackups([copy, other, parent], 'source')

    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('source:server:srv-a')
    expect(groups[0].name).toBe('Alpha')
    expect(ids(groups[0])).toEqual(['other', 'parent', 'copy'])
  })

  test('multiple copies keep their incoming order after the parent', () => {
    const parent = backup({ id: 'parent' })
    const copy1 = backup({ id: 'copy-1', copyOfConfigId: 'parent' })
    const copy2 = backup({ id: 'copy-2', copyOfConfigId: 'parent' })
    const other = backup({ id: 'other' })

    const groups = groupBackups([parent, copy1, other, copy2], 'source')
    expect(groups).toHaveLength(1)
    expect(ids(groups[0])).toEqual(['parent', 'copy-1', 'copy-2', 'other'])
  })

  test('a copy whose parent is filtered out uses the parent endpoint from the full list', () => {
    const parent = backup({
      id: 'parent',
      sourceKind: 'server',
      serverId: 'srv-a',
      server: { id: 'srv-a', name: 'Alpha' },
    })
    const copy = backup({
      id: 'copy',
      copyOfConfigId: 'parent',
      sourceKind: 'local',
    })
    const other = backup({
      id: 'other',
      sourceKind: 'server',
      serverId: 'srv-a',
      server: { id: 'srv-a', name: 'Alpha' },
    })

    const groups = groupBackups([copy, other], 'source', [parent, copy, other])

    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('source:server:srv-a')
    expect(groups[0].name).toBe('Alpha')
    // The parent is not visible, so the copy keeps its own incoming position.
    expect(ids(groups[0])).toEqual(['copy', 'other'])
  })

  test('a missing parent falls back to the copy own source endpoint', () => {
    const copy = backup({
      id: 'copy',
      copyOfConfigId: 'deleted-parent',
      sourceKind: 'server',
      serverId: 'srv-b',
      server: { id: 'srv-b', name: 'Beta' },
    })

    const groups = groupBackups([copy], 'source', [copy])

    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe('source:server:srv-b')
    expect(groups[0].name).toBe('Beta')
    expect(ids(groups[0])).toEqual(['copy'])
  })

  test('cycles fall back to each backup own source without looping', () => {
    const a = backup({
      id: 'a',
      copyOfConfigId: 'b',
      sourceKind: 'server',
      serverId: 'srv-a',
      server: { id: 'srv-a', name: 'Alpha' },
    })
    const b = backup({
      id: 'b',
      copyOfConfigId: 'a',
      sourceKind: 'server',
      serverId: 'srv-b',
      server: { id: 'srv-b', name: 'Beta' },
    })
    const self = backup({ id: 'self', copyOfConfigId: 'self' })

    const groups = groupBackups([a, b, self], 'source')
    const byKey = new Map(groups.map((group) => [group.key, ids(group)]))

    expect(byKey.get('source:server:srv-a')).toEqual(['a'])
    expect(byKey.get('source:server:srv-b')).toEqual(['b'])
    expect(byKey.get('source:local')).toEqual(['self'])
  })

  test('by destination a copy uses its own destination', () => {
    const parent = backup({
      id: 'parent',
      destinationKind: 'local',
    })
    const copy = backup({
      id: 'copy',
      copyOfConfigId: 'parent',
      destinationKind: 'server',
      destinationServerId: 'dest-1',
      destinationServer: { id: 'dest-1', name: 'Offsite' },
    })

    const groups = groupBackups([parent, copy], 'destination')

    // Group names sort: "Offsite" before "This host".
    expect(groups.map((group) => group.key)).toEqual([
      'destination:server:dest-1',
      'destination:local',
    ])
    expect(groups.map(ids)).toEqual([['copy'], ['parent']])
  })
})

describe('group ordering and summaries', () => {
  test('groups sort by name case-insensitively with key tie-break', () => {
    const backups = [
      backup({ id: 'z', sourceKind: 'server', serverId: 's-z', server: { name: 'zeta' } }),
      backup({ id: 'b2', sourceKind: 'server', serverId: 's-b', server: { name: 'Beta' } }),
      backup({ id: 'a2', sourceKind: 'server', serverId: 's-2', server: { name: 'alpha' } }),
      backup({ id: 'b1', sourceKind: 'server', serverId: 's-a', server: { name: 'Beta' } }),
      backup({ id: 'a1', sourceKind: 'server', serverId: 's-1', server: { name: 'Alpha' } }),
    ]

    const groups = groupBackups(backups, 'source')
    expect(groups.map((group) => group.key)).toEqual([
      'source:server:s-1',
      'source:server:s-2',
      'source:server:s-a',
      'source:server:s-b',
      'source:server:s-z',
    ])
  })

  test('keeps incoming order inside a group and counts health badges', () => {
    const backups = [
      backup({
        id: 'first',
        enabled: false,
        overdue: true,
        latestRun: { status: 'failed' },
      }),
      backup({
        id: 'second',
        latestRun: { status: 'running' },
      }),
      backup({
        id: 'third',
        latestRun: { status: 'success' },
      }),
      backup({
        id: 'fourth',
        latestRun: { status: 'failed' },
        overdue: true,
      }),
    ]

    const groups = groupBackups(backups, 'source')
    expect(groups).toHaveLength(1)
    expect(ids(groups[0])).toEqual(['first', 'second', 'third', 'fourth'])
    expect(groups[0].summary).toEqual({
      failed: 2,
      running: 1,
      overdue: 2,
      paused: 1,
    })
  })

  test('summaries only count the displayed (filtered) backups', () => {
    const all = [
      backup({ id: 'failed', latestRun: { status: 'failed' } }),
      backup({ id: 'paused', enabled: false }),
    ]

    const groups = groupBackups([all[1]], 'source', all)
    expect(groups[0].summary).toEqual({
      failed: 0,
      running: 0,
      overdue: 0,
      paused: 1,
    })
  })
})

describe('backup list preferences', () => {
  test('defaults are ungrouped card view with nothing collapsed', () => {
    expect(parseBackupListPreferences(null)).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
    expect(parseBackupListPreferences(undefined)).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
  })

  test('corrupt JSON falls back to defaults', () => {
    expect(parseBackupListPreferences('{oops')).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
    expect(parseBackupListPreferences('null')).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
    expect(parseBackupListPreferences('[]')).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
  })

  test('unknown values fall back per field', () => {
    expect(
      parseBackupListPreferences(
        JSON.stringify({
          groupBy: 'team',
          view: 'table',
          collapsedGroups: 'all',
          extra: true,
        })
      )
    ).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })

    expect(
      parseBackupListPreferences(
        JSON.stringify({ groupBy: 'source', view: 'table' })
      )
    ).toEqual({
      groupBy: 'source',
      view: 'cards',
      collapsedGroups: [],
    })
  })

  test('keeps valid values and cleans collapsed group keys', () => {
    expect(
      parseBackupListPreferences(
        JSON.stringify({
          groupBy: 'destination',
          view: 'list',
          collapsedGroups: ['destination:local', 7, 'destination:local', '', 'x'],
        })
      )
    ).toEqual({
      groupBy: 'destination',
      view: 'list',
      collapsedGroups: ['destination:local', 'x'],
    })
  })

  test('field parsers validate values', () => {
    expect(parseBackupGroupBy('source')).toBe('source')
    expect(parseBackupGroupBy('destination')).toBe('destination')
    expect(parseBackupGroupBy('none')).toBe('none')
    expect(parseBackupGroupBy('other')).toBe('none')
    expect(parseBackupListView('list')).toBe('list')
    expect(parseBackupListView('cards')).toBe('cards')
    expect(parseBackupListView('grid')).toBe('cards')
  })

  test('storage helpers are safe outside a browser', () => {
    expect(readBackupListPreferences()).toEqual({
      groupBy: 'none',
      view: 'cards',
      collapsedGroups: [],
    })
    expect(() =>
      writeBackupListPreferences({
        groupBy: 'source',
        view: 'list',
        collapsedGroups: ['source:local'],
      })
    ).not.toThrow()
    expect(BACKUP_LIST_PREFERENCES_KEY).toBe('lazybackup.backupsList')
  })
})
