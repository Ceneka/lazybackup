import { describe, expect, test } from 'bun:test';
import {
  buildRestoreSnapshot,
  effectiveRestoreConfig,
  historyArtifactIsEncrypted,
  parseRestoreSnapshot,
  resolveDbRestoreConnection,
  restoreDefaultsFromSnapshot,
  snapshotDiffersFromConfig,
} from './restore-snapshot';

const baseConfig = {
  sourceKind: 'server' as const,
  serverId: 'srv-1',
  sourceType: 'path' as const,
  sourcePath: '/srv/app',
  destinationKind: 'local' as const,
  destinationPath: '/backups/app',
  enableEncryption: false,
  enableVersioning: true,
};

describe('buildRestoreSnapshot', () => {
  test('captures restore-relevant fields and derives db/volume names', () => {
    const capturedAt = new Date('2026-08-07T23:15:01.000Z');
    expect(
      buildRestoreSnapshot(
        {
          ...baseConfig,
          sourceType: 'database',
          sourcePath: 'appdb',
          dbEngine: 'postgres',
          destinationKind: 's3',
          destinationS3ProfileId: 's3-1',
          destinationPath: 'backups/app',
          enableEncryption: true,
        },
        { capturedAt }
      )
    ).toMatchObject({
      version: 1,
      capturedAt: capturedAt.toISOString(),
      sourceKind: 'server',
      serverId: 'srv-1',
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbName: 'appdb',
      volumeName: null,
      destinationKind: 's3',
      destinationS3ProfileId: 's3-1',
      destinationPath: 'backups/app',
      enableEncryption: true,
      enableVersioning: true,
    });
  });

  test('volume snapshots keep the volume name', () => {
    const snapshot = buildRestoreSnapshot({
      ...baseConfig,
      sourceKind: 'local',
      serverId: null,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    });
    expect(snapshot.volumeName).toBe('app_data');
    expect(snapshot.dbName).toBeNull();
  });
});

describe('parseRestoreSnapshot', () => {
  test('round-trips JSON and ignores invalid/legacy values', () => {
    const snapshot = buildRestoreSnapshot(baseConfig);
    expect(parseRestoreSnapshot(JSON.stringify(snapshot))).toEqual(snapshot);
    expect(parseRestoreSnapshot('')).toBeNull();
    expect(parseRestoreSnapshot('{not json')).toBeNull();
    expect(parseRestoreSnapshot({ version: 99 })).toBeNull();
    expect(parseRestoreSnapshot(null)).toBeNull();
  });

  test('keeps the internal encryption recipient fingerprint without affecting restores', () => {
    const hash = 'b'.repeat(64);
    const snapshot = {
      ...buildRestoreSnapshot({ ...baseConfig, enableEncryption: true }),
      encryptionRecipientsHash: hash,
    };
    expect(parseRestoreSnapshot(JSON.stringify(snapshot))?.encryptionRecipientsHash).toBe(hash);
    const effective = effectiveRestoreConfig(snapshot, {
      ...baseConfig,
      enableEncryption: true,
    });
    expect(effective.enableEncryption).toBe(true);
    expect(effective.sourcePath).toBe('/srv/app');
    expect('encryptionRecipientsHash' in effective).toBe(false);
  });
});

describe('historyArtifactIsEncrypted (B8)', () => {
  const manifestSnapshot = (enableDedup: boolean, enableEncryption: boolean) =>
    JSON.stringify({
      ...buildRestoreSnapshot({ ...baseConfig, enableDedup, enableEncryption }),
    });

  test('treats .age artifacts and encrypted dedup manifests as encrypted', () => {
    expect(
      historyArtifactIsEncrypted({ artifactPath: '/backups/app.tar.gz.age' })
    ).toBe(true);
    expect(
      historyArtifactIsEncrypted({
        artifactPath: '/backups/app.tar.gz.chunks.json',
        configSnapshot: manifestSnapshot(true, true),
      })
    ).toBe(true);
  });

  test('leaves plain and plain dedup manifests unencrypted', () => {
    expect(
      historyArtifactIsEncrypted({
        artifactPath: '/backups/app.tar.gz',
        configSnapshot: manifestSnapshot(false, false),
      })
    ).toBe(false);
    expect(
      historyArtifactIsEncrypted({
        artifactPath: '/backups/app.tar.gz.chunks.json',
        configSnapshot: manifestSnapshot(true, false),
      })
    ).toBe(false);
    // A plain file named *.chunks.json is not a dedup manifest.
    expect(
      historyArtifactIsEncrypted({
        artifactPath: '/backups/app.chunks.json',
        configSnapshot: manifestSnapshot(false, true),
      })
    ).toBe(false);
    expect(
      historyArtifactIsEncrypted({
        artifactPath: '/backups/app.chunks.json',
        configSnapshot: null,
      })
    ).toBe(false);
  });
});

describe('effectiveRestoreConfig', () => {
  test('legacy rows fall back to the live config', () => {
    const effective = effectiveRestoreConfig(null, baseConfig);
    expect(effective.snapshot).toBeNull();
    expect(effective.sourcePath).toBe('/srv/app');
    expect(effective.destinationPath).toBe('/backups/app');
    expect(effective.sourceKind).toBe('server');
  });

  test('snapshot wins over an edited live config', () => {
    const snapshot = buildRestoreSnapshot(baseConfig);
    const effective = effectiveRestoreConfig(snapshot, {
      ...baseConfig,
      sourcePath: '/srv/app-v2',
      serverId: 'srv-2',
      destinationKind: 'server',
      destinationServerId: 'srv-2',
      destinationPath: '/backups/v2',
    });
    expect(effective.sourcePath).toBe('/srv/app');
    expect(effective.serverId).toBe('srv-1');
    expect(effective.destinationKind).toBe('local');
    expect(effective.destinationPath).toBe('/backups/app');
  });
});

describe('restoreDefaultsFromSnapshot (contract C5)', () => {
  test('fills path defaults and reports changed config', () => {
    const snapshot = buildRestoreSnapshot(baseConfig);
    expect(
      restoreDefaultsFromSnapshot(snapshot, {
        ...baseConfig,
        sourcePath: '/srv/app-v2',
      })
    ).toEqual({
      targetPath: '/srv/app',
      targetServerId: 'srv-1',
      databaseName: null,
      volumeName: null,
      configChangedSinceRun: true,
    });
  });

  test('returns null for legacy rows without a snapshot', () => {
    expect(restoreDefaultsFromSnapshot(null, baseConfig)).toBeNull();
  });

  test('database and volume defaults use the snapshotted names', () => {
    const dbSnapshot = buildRestoreSnapshot({
      ...baseConfig,
      sourceType: 'database',
      sourcePath: 'appdb',
      dbEngine: 'postgres',
      dbClient: 'docker',
      dbContainer: 'pg',
      dbHost: 'db.internal',
      dbPort: 5433,
      dbUser: 'app',
    });
    const dbDefaults = restoreDefaultsFromSnapshot(dbSnapshot, baseConfig);
    expect(dbDefaults?.databaseName).toBe('appdb');
    expect(dbDefaults?.databaseConnection).toEqual({
      engine: 'postgres',
      client: 'docker',
      container: 'pg',
      host: 'db.internal',
      port: 5433,
      user: 'app',
    });

    const volumeSnapshot = buildRestoreSnapshot({
      ...baseConfig,
      sourceKind: 'local',
      serverId: null,
      sourceType: 'docker_volume',
      sourcePath: 'app_data',
    });
    expect(restoreDefaultsFromSnapshot(volumeSnapshot, baseConfig)?.volumeName).toBe(
      'app_data'
    );
  });

  test('Git snapshots do not expose the repo URL as a target path', () => {
    const snapshot = buildRestoreSnapshot({
      ...baseConfig,
      sourceKind: 'git',
      serverId: null,
      sourceType: 'git_repo',
      sourcePath: 'git-mirror',
    });
    const defaults = restoreDefaultsFromSnapshot(snapshot, {
      ...baseConfig,
      sourceKind: 'git',
    });
    expect(defaults?.targetPath).toBeNull();
    expect(defaults?.targetServerId).toBeNull();
  });

  test('detects only restore-relevant edits', () => {
    const snapshot = buildRestoreSnapshot(baseConfig);
    expect(snapshotDiffersFromConfig(snapshot, baseConfig)).toBe(false);
    expect(
      snapshotDiffersFromConfig(snapshot, { ...baseConfig, name: 'renamed' } as never)
    ).toBe(false);
    expect(
      snapshotDiffersFromConfig(snapshot, { ...baseConfig, enableVersioning: false })
    ).toBe(true);
    expect(
      snapshotDiffersFromConfig(snapshot, { ...baseConfig, preserveMetadata: true })
    ).toBe(true);
  });

  test('preserveMetadata is snapshotted, parsed and used by restores', () => {
    const snapshot = buildRestoreSnapshot({
      ...baseConfig,
      sourceKind: 'local',
      serverId: null,
      preserveMetadata: true,
    });
    expect(snapshot.preserveMetadata).toBe(true);
    const parsed = parseRestoreSnapshot(JSON.stringify(snapshot));
    expect(parsed?.preserveMetadata).toBe(true);
    const effective = effectiveRestoreConfig(parsed, {
      ...baseConfig,
      sourceKind: 'local',
      serverId: null,
      preserveMetadata: false,
    });
    expect(effective.preserveMetadata).toBe(true);
    // Older snapshots without the field default to false.
    const legacy = { ...snapshot } as Record<string, unknown>;
    delete legacy.preserveMetadata;
    expect(parseRestoreSnapshot(legacy)?.preserveMetadata).toBe(false);
  });
});

describe('database connection in the restore snapshot', () => {
  const runConfig = {
    sourceKind: 'server',
    sourceType: 'database',
    serverId: 's1',
    sourcePath: 'appdb',
    dbEngine: 'postgres',
    dbHost: 'db-old.internal',
    dbPort: 5432,
    dbUser: 'app',
    dbClient: 'docker',
    dbContainer: 'pg-old',
    destinationKind: 'local',
    destinationPath: '/backups/app',
  };

  test('restores into the database the dump came from, not the edited one', () => {
    const snapshot = buildRestoreSnapshot(runConfig);
    const edited = { ...runConfig, dbHost: 'db-new.internal', dbContainer: 'pg-new' };
    const effective = effectiveRestoreConfig(parseRestoreSnapshot(JSON.stringify(snapshot)), edited);
    expect(effective.dbHost).toBe('db-old.internal');
    expect(effective.dbContainer).toBe('pg-old');
    expect(snapshotDiffersFromConfig(snapshot, edited)).toBe(true);
  });

  test('older snapshots without connection fields fall back to the live config', () => {
    const { dbHost, dbPort, dbUser, dbClient, dbContainer, ...legacy } =
      buildRestoreSnapshot(runConfig);
    void dbHost; void dbPort; void dbUser; void dbClient; void dbContainer;
    const parsed = parseRestoreSnapshot(JSON.stringify(legacy));
    const effective = effectiveRestoreConfig(parsed, { ...runConfig, dbHost: 'db-new.internal' });
    expect(effective.dbHost).toBe('db-new.internal');
    expect(snapshotDiffersFromConfig(parsed!, { ...runConfig, dbHost: 'db-new.internal' })).toBe(false);
  });
});

describe('resolveDbRestoreConnection for linked copies', () => {
  const copyRow = {
    dbEngine: null,
    dbClient: null,
    dbContainer: null,
    dbHost: null,
    dbPort: null,
    dbUser: null,
    dbPassword: null,
  };
  const parentRow = {
    dbEngine: 'postgres',
    dbClient: 'docker',
    dbContainer: 'pg-parent',
    dbHost: 'db-parent.internal',
    dbPort: 5433,
    dbUser: 'app',
    dbPassword: 'parent-secret',
  };

  test('uses the parent password (never snapshotted) and fills legacy db fields', () => {
    // A legacy parent snapshot without connection fields: effective falls back
    // to the copy row (all null), so the parent row must supply the values.
    const snapshot = {
      ...buildRestoreSnapshot({
        sourceKind: 'server',
        sourceType: 'database',
        serverId: 's1',
        sourcePath: 'appdb',
        dbEngine: 'postgres',
        destinationKind: 'local',
        destinationPath: '/backups/app',
      }),
    } as Record<string, unknown>;
    delete snapshot.dbHost;
    delete snapshot.dbPort;
    delete snapshot.dbUser;
    delete snapshot.dbClient;
    delete snapshot.dbContainer;
    const parsed = parseRestoreSnapshot(snapshot)!;
    const effective = effectiveRestoreConfig(parsed, copyRow as never);
    expect(
      resolveDbRestoreConnection({ effective, config: copyRow, parent: parentRow })
    ).toEqual(parentRow);
  });

  test('snapshot values win over both configs; the parent only adds the password', () => {
    const live = { ...parentRow, dbHost: 'live.internal', dbPassword: 'live-secret' };
    const effective = effectiveRestoreConfig(
      buildRestoreSnapshot({
        sourceKind: 'server',
        sourceType: 'database',
        serverId: 's1',
        sourcePath: 'appdb',
        dbEngine: 'postgres',
        dbHost: 'db-run.internal',
        dbPort: 5432,
        dbUser: 'run-user',
        dbClient: 'native',
        dbContainer: null,
        destinationKind: 'local',
        destinationPath: '/backups/app',
      }),
      live as never
    );
    const resolved = resolveDbRestoreConnection({
      effective,
      config: live,
      parent: parentRow,
    });
    expect(resolved.dbHost).toBe('db-run.internal');
    expect(resolved.dbUser).toBe('run-user');
    expect(resolved.dbPassword).toBe('parent-secret');
  });

  test('a normal run keeps its live password', () => {
    const live = { ...parentRow, dbPassword: 'live-secret' };
    const effective = effectiveRestoreConfig(null, live as never);
    expect(
      resolveDbRestoreConnection({ effective, config: live }).dbPassword
    ).toBe('live-secret');
  });
});
