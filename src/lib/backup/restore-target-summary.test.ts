import { describe, expect, test } from 'bun:test';
import {
  buildRestoreTargetSummary,
  formatRestoreTarget,
  parseRestoreTargetSummary,
} from './restore-target-summary';

describe('buildRestoreTargetSummary', () => {
  test('path restore keeps the run target when nothing is requested', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'path',
      serverId: 'srv-1',
      sourcePath: '/srv/app',
      request: {},
      retargeted: false,
    });
    expect(target).toEqual({
      hostKind: 'server',
      serverId: 'srv-1',
      path: '/srv/app',
      database: null,
      volume: null,
      retargeted: false,
    });
  });

  test('a retargeted path records the new path and server', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'path',
      serverId: 'srv-1',
      sourcePath: '/srv/app',
      request: {
        targetPath: '/srv/app-restore-20261212-1504',
        targetServerId: 'srv-2',
      },
      retargeted: true,
    });
    expect(target.hostKind).toBe('server');
    expect(target.serverId).toBe('srv-2');
    expect(target.path).toBe('/srv/app-restore-20261212-1504');
    expect(target.retargeted).toBe(true);
  });

  test('local and S3 hosts are recorded without a server id', () => {
    expect(
      buildRestoreTargetSummary({
        sourceKind: 'local',
        sourceType: 'path',
        sourcePath: '/srv/app',
        request: {},
        retargeted: false,
      }).hostKind
    ).toBe('local');
    const s3 = buildRestoreTargetSummary({
      sourceKind: 's3',
      sourceType: 'path',
      sourcePath: 'bucket/app',
      request: {},
      retargeted: false,
    });
    expect(s3.hostKind).toBe('s3');
    expect(s3.serverId).toBeNull();
  });

  test('database and volume restores record their names', () => {
    const database = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'database',
      serverId: 'srv-1',
      sourcePath: 'app',
      dbName: 'app',
      request: {},
      retargeted: false,
    });
    expect(database.database).toBe('app');
    expect(database.path).toBeNull();

    const volume = buildRestoreTargetSummary({
      sourceKind: 'local',
      sourceType: 'docker_volume',
      sourcePath: 'data',
      volumeName: 'data',
      request: { volumeName: 'data-scratch' },
      retargeted: true,
    });
    expect(volume.volume).toBe('data-scratch');
    expect(volume.hostKind).toBe('local');
  });

  test('Git restores record the typed directory', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'git',
      sourceType: 'git_repo',
      sourcePath: 'mirror',
      request: { targetPath: '/srv/git-restore' },
      retargeted: true,
    });
    expect(target.path).toBe('/srv/git-restore');
    expect(target.hostKind).toBe('local');
  });

  test('database restores record host/port/user overrides but never the password', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'database',
      serverId: 'srv-1',
      sourcePath: 'app',
      dbName: 'app',
      request: {
        databaseName: 'app_restore_20261231',
        databaseTarget: {
          host: 'db.internal',
          port: 5433,
          user: 'newuser',
          password: 'super-secret',
        },
      },
      retargeted: true,
    });
    expect(target).toEqual({
      hostKind: 'server',
      serverId: 'srv-1',
      path: null,
      database: 'app_restore_20261231',
      databaseHost: 'db.internal',
      databasePort: 5433,
      databaseUser: 'newuser',
      volume: null,
      retargeted: true,
    });
    expect(JSON.stringify(target)).not.toContain('super-secret');
    expect(parseRestoreTargetSummary(JSON.stringify(target))).toEqual(target);
    expect(formatRestoreTarget(target, 'prod-box')).toBe(
      'prod-box · database app_restore_20261231 on newuser@db.internal:5433'
    );
    expect(
      parseRestoreTargetSummary(JSON.stringify({ database: 'app' })),
    ).toEqual({
      hostKind: 'local',
      serverId: null,
      path: null,
      database: 'app',
      volume: null,
      retargeted: false,
    });
  });
});

describe('formatRestoreTarget', () => {
  test('qualifies the target with the host', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'path',
      serverId: 'srv-1',
      sourcePath: '/srv/app',
      request: { targetPath: '/srv/app-restore' },
      retargeted: true,
    });
    expect(formatRestoreTarget(target, 'prod-box')).toBe(
      'prod-box · /srv/app-restore'
    );
    expect(formatRestoreTarget({ ...target, serverId: null }, null)).toBe(
      'server · /srv/app-restore'
    );
  });

  test('local and S3 labels stay compact', () => {
    const local = buildRestoreTargetSummary({
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/srv/app',
      request: {},
      retargeted: false,
    });
    expect(formatRestoreTarget(local)).toBe('/srv/app');

    const database = buildRestoreTargetSummary({
      sourceKind: 'local',
      sourceType: 'database',
      sourcePath: 'app',
      request: {},
      retargeted: false,
    });
    expect(formatRestoreTarget(database)).toBe('database app');
  });
});

describe('parseRestoreTargetSummary', () => {
  test('round-trips a stored summary', () => {
    const target = buildRestoreTargetSummary({
      sourceKind: 'server',
      sourceType: 'path',
      serverId: 'srv-1',
      sourcePath: '/srv/app',
      request: {},
      retargeted: false,
    });
    expect(parseRestoreTargetSummary(JSON.stringify(target))).toEqual(target);
  });

  test('malformed or empty values render as null', () => {
    expect(parseRestoreTargetSummary(null)).toBeNull();
    expect(parseRestoreTargetSummary('')).toBeNull();
    expect(parseRestoreTargetSummary('{oops')).toBeNull();
    expect(parseRestoreTargetSummary(42)).toBeNull();
  });

  test('legacy/partial JSON falls back to a local target', () => {
    expect(parseRestoreTargetSummary(JSON.stringify({ path: '/srv/app' }))).toEqual({
      hostKind: 'local',
      serverId: null,
      path: '/srv/app',
      database: null,
      volume: null,
      retargeted: false,
    });
  });
});
