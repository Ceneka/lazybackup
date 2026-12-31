import { describe, expect, test } from 'bun:test';
import {
  appendBulkDestinationSlug,
  bulkBackupName,
  deriveBulkTargets,
  filterListedDatabases,
  findDatabaseCoverName,
  findVolumeCoverName,
  normalizeBulkDestinationBase,
} from './bulk';

describe('bulk backup naming and destinations', () => {
  test('uses just the item name for an empty or default template name', () => {
    expect(bulkBackupName('', 'app_data')).toBe('app_data');
    expect(bulkBackupName('   ', 'app_data')).toBe('app_data');
    expect(bulkBackupName('Docker volume', 'app_data')).toBe('app_data');
    expect(bulkBackupName('Volumes', 'app_data')).toBe('Volumes - app_data');
  });

  test('appends a slug to local, server, S3 and peer destinations', () => {
    expect(appendBulkDestinationSlug('local', '/backups/nas', 'app-data')).toBe(
      '/backups/nas/app-data'
    );
    expect(appendBulkDestinationSlug('local', '/', 'app-data')).toBe('/app-data');
    expect(appendBulkDestinationSlug('server', '~/backups/', 'app-data')).toBe(
      '~/backups/app-data'
    );
    expect(appendBulkDestinationSlug('server', '/', 'app-data')).toBe('/app-data');
    expect(appendBulkDestinationSlug('s3', 'backups//', 'app-data')).toBe(
      'backups/app-data'
    );
    expect(appendBulkDestinationSlug('peer', '/my folder/', 'app-data')).toBe(
      '/my folder/app-data'
    );
  });

  test('normalizes non-local bases so every segment is usable', () => {
    expect(normalizeBulkDestinationBase('s3', 'a//b/./')).toBe('a/b');
    expect(normalizeBulkDestinationBase('server', '/srv//backups/')).toBe(
      '/srv/backups'
    );
    expect(normalizeBulkDestinationBase('local', '/a//b/')).toBe('/a//b');
  });

  test('colliding slugs and existing destinations get -2, -3 suffixes', () => {
    const targets = deriveBulkTargets(
      {
        kind: 'volume',
        templateName: 'Volumes',
        templateDestination: '/backups/vols',
        destinationKind: 'local',
        items: [
          { volumeName: 'app_data' },
          { volumeName: 'app.data' },
          { volumeName: 'app-data' },
        ],
      },
      (path) => path === '/backups/vols/app-data-2'
    );
    expect(targets.map((t) => t.name)).toEqual([
      'Volumes - app_data',
      'Volumes - app.data',
      'Volumes - app-data',
    ]);
    expect(targets.map((t) => t.destinationPath)).toEqual([
      '/backups/vols/app-data',
      '/backups/vols/app-data-3',
      '/backups/vols/app-data-4',
    ]);
  });
});

describe('database list filtering', () => {
  test('hides system databases and keeps postgres once, sorted', () => {
    expect(
      filterListedDatabases([
        'template0',
        'template1',
        'information_schema',
        'performance_schema',
        'mysql',
        'sys',
        'postgres',
        'app',
        'app',
        '  shop  ',
        '',
      ])
    ).toEqual(['app', 'postgres', 'shop']);
  });
});

describe('existing backup coverage', () => {
  const backups = [
    {
      name: 'Vol on box A',
      sourceKind: 'server',
      serverId: 'srv-a',
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    },
    {
      name: 'Vol locally',
      sourceKind: 'local',
      serverId: null,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    },
    {
      name: 'Linked copy',
      copyOfConfigId: 'parent',
      sourceKind: 'local',
      sourceType: 'docker_volume',
      sourcePath: 'copy_data',
    },
  ];

  test('volume badge matches the same host only and ignores copies', () => {
    expect(
      findVolumeCoverName(
        backups,
        { sourceKind: 'server', serverId: 'srv-a' },
        'app_data'
      )
    ).toBe('Vol on box A');
    expect(
      findVolumeCoverName(
        backups,
        { sourceKind: 'server', serverId: 'srv-b' },
        'app_data'
      )
    ).toBeNull();
    expect(
      findVolumeCoverName(backups, { sourceKind: 'local', serverId: '' }, 'app_data')
    ).toBe('Vol locally');
    expect(
      findVolumeCoverName(backups, { sourceKind: 'local', serverId: '' }, 'copy_data')
    ).toBeNull();
  });

  test('database badge matches engine, client, host, port and container', () => {
    const dbBackups = [
      {
        name: 'Shop DB',
        sourceKind: 'server',
        serverId: 'srv-a',
        sourceType: 'database',
        sourcePath: 'shop',
        dbEngine: 'postgres',
        dbClient: 'docker',
        dbContainer: 'pg',
        dbHost: '127.0.0.1',
        dbPort: null,
      },
    ];
    const base = {
      sourceKind: 'server',
      serverId: 'srv-a',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'pg',
      dbHost: '127.0.0.1',
      dbPort: '',
    };
    expect(findDatabaseCoverName(dbBackups, base, 'shop')).toBe('Shop DB');
    expect(findDatabaseCoverName(dbBackups, base, 'other')).toBeNull();
    expect(
      findDatabaseCoverName(dbBackups, { ...base, dbContainer: 'pg2' }, 'shop')
    ).toBeNull();
    expect(
      findDatabaseCoverName(dbBackups, { ...base, serverId: 'srv-b' }, 'shop')
    ).toBeNull();
    expect(
      findDatabaseCoverName(dbBackups, { ...base, dbPort: '5433' }, 'shop')
    ).toBeNull();
  });
});
