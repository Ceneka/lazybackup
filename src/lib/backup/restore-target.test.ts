import { describe, expect, test } from 'bun:test';
import {
  RESTORE_S3_SOURCE_TO_SERVER,
  RESTORE_SERVER_RETARGET_REQUIRED,
  resolveRestoreHost,
  restoreRequestIsRetarget,
} from './restore-target';

describe('resolveRestoreHost', () => {
  test('requires confirm=true', () => {
    expect(() =>
      resolveRestoreHost({
        sourceKind: 'local',
        confirm: false,
      })
    ).toThrow(/confirm=true/i);
  });

  test('local source with no target stays on this host', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 'local',
        originalServerId: 'ignored',
        confirm: true,
      })
    ).toEqual({
      kind: 'local',
      serverId: null,
      originalServerId: null,
      retargeted: false,
    });
  });

  test('local source onto a server requires allowRetarget', () => {
    expect(() =>
      resolveRestoreHost({
        sourceKind: 'local',
        targetServerId: 's2',
        confirm: true,
      })
    ).toThrow(RESTORE_SERVER_RETARGET_REQUIRED);

    expect(
      resolveRestoreHost({
        sourceKind: 'local',
        targetServerId: 's2',
        confirm: true,
        allowRetarget: true,
      })
    ).toEqual({
      kind: 'server',
      serverId: 's2',
      originalServerId: null,
      retargeted: true,
    });
  });

  test('server source defaults to the original server', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 'server',
        originalServerId: 's1',
        confirm: true,
      })
    ).toEqual({
      kind: 'server',
      serverId: 's1',
      originalServerId: 's1',
      retargeted: false,
    });
  });

  test('same server id is not a retarget', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 'server',
        originalServerId: 's1',
        targetServerId: 's1',
        confirm: true,
      })
    ).toEqual({
      kind: 'server',
      serverId: 's1',
      originalServerId: 's1',
      retargeted: false,
    });
  });

  test('retarget without allowRetarget throws', () => {
    expect(() =>
      resolveRestoreHost({
        sourceKind: 'server',
        originalServerId: 's1',
        targetServerId: 's2',
        confirm: true,
      })
    ).toThrow(RESTORE_SERVER_RETARGET_REQUIRED);
  });

  test('restore to a different server id uses that server', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 'server',
        originalServerId: 's1',
        targetServerId: 's2',
        confirm: true,
        allowRetarget: true,
      })
    ).toEqual({
      kind: 'server',
      serverId: 's2',
      originalServerId: 's1',
      retargeted: true,
    });
  });

  test('S3 source stays on S3 and rejects an SSH target', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 's3',
        confirm: true,
      })
    ).toEqual({
      kind: 's3',
      serverId: null,
      originalServerId: null,
      retargeted: false,
    });
    expect(() =>
      resolveRestoreHost({
        sourceKind: 's3',
        targetServerId: 's2',
        confirm: true,
        allowRetarget: true,
      })
    ).toThrow(RESTORE_S3_SOURCE_TO_SERVER);
  });

  test('git source restores like this host', () => {
    expect(
      resolveRestoreHost({
        sourceKind: 'git',
        originalServerId: 'ignored',
        confirm: true,
      })
    ).toEqual({
      kind: 'local',
      serverId: null,
      originalServerId: null,
      retargeted: false,
    });
  });
});

describe('restoreRequestIsRetarget', () => {
  const localPath = {
    sourceType: 'path',
    sourceKind: 'local',
    sourcePath: '/srv/app',
    serverId: null,
  } as const;
  const serverPath = {
    sourceType: 'path',
    sourceKind: 'server',
    sourcePath: '/srv/app',
    serverId: 's1',
  } as const;
  const sqlite = {
    sourceType: 'database',
    sourceKind: 'local',
    sourcePath: '/srv/app/app.db',
    dbName: '/srv/app/app.db',
    serverId: null,
  } as const;
  const volume = {
    sourceType: 'docker_volume',
    sourceKind: 'server',
    sourcePath: 'appdata',
    volumeName: 'appdata',
    serverId: 's1',
  } as const;

  test('an in-place restore is not a retarget', () => {
    expect(restoreRequestIsRetarget({}, localPath)).toBe(false);
    expect(
      restoreRequestIsRetarget({ targetPath: '/srv/app' }, localPath)
    ).toBe(false);
    expect(
      restoreRequestIsRetarget({ targetPath: '/srv/app/' }, localPath)
    ).toBe(false);
    expect(
      restoreRequestIsRetarget({ targetPath: '/srv/./app' }, localPath)
    ).toBe(false);
    expect(
      restoreRequestIsRetarget({ targetServerId: 's1' }, serverPath)
    ).toBe(false);
    expect(
      restoreRequestIsRetarget(
        { databaseName: '/srv/app/app.db' },
        sqlite
      )
    ).toBe(false);
    expect(
      restoreRequestIsRetarget({ volumeName: 'appdata' }, volume)
    ).toBe(false);
  });

  test('a different path, database, volume or server is a retarget', () => {
    expect(
      restoreRequestIsRetarget({ targetPath: '/srv/other' }, localPath)
    ).toBe(true);
    expect(
      restoreRequestIsRetarget({ targetServerId: 's2' }, serverPath)
    ).toBe(true);
    // Local source restored onto any SSH host.
    expect(
      restoreRequestIsRetarget({ targetServerId: 's1' }, localPath)
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        { databaseName: '/srv/app/other.db' },
        sqlite
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget({ volumeName: 'other' }, volume)
    ).toBe(true);
  });

  test('explicit allowRetarget always counts', () => {
    expect(
      restoreRequestIsRetarget({ allowRetarget: true }, localPath)
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        { allowRetarget: true, targetPath: '/srv/app' },
        localPath
      )
    ).toBe(true);
  });

  test('a Git source has no original filesystem target', () => {
    expect(
      restoreRequestIsRetarget(
        { targetPath: '/srv/repo' },
        {
          sourceType: 'git_repo',
          sourceKind: 'git',
          sourcePath: 'git-mirror',
          serverId: null,
        }
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        {},
        {
          sourceType: 'git_repo',
          sourceKind: 'git',
          sourcePath: 'git-mirror',
          serverId: null,
        }
      )
    ).toBe(false);
  });

  test('database connection overrides retarget only when host/client/container/user changes', () => {
    const database = {
      sourceType: 'database',
      sourceKind: 'local',
      sourcePath: 'app',
      dbName: 'app',
      dbClient: 'native',
      dbContainer: null,
      dbHost: '127.0.0.1',
      dbUser: 'app',
      serverId: null,
    } as const;
    expect(
      restoreRequestIsRetarget(
        {
          databaseName: 'app',
          databaseTarget: { host: '127.0.0.1', user: 'app', port: 5433 },
        },
        database
      )
    ).toBe(false);
    expect(
      restoreRequestIsRetarget(
        { databaseTarget: { host: '10.0.0.5' } },
        database
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        { databaseTarget: { user: 'newuser' } },
        database
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        { databaseTarget: { client: 'docker', container: 'db' } },
        database
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        {
          databaseTarget: {
            client: 'docker',
            container: 'other',
          },
        },
        { ...database, dbClient: 'docker', dbContainer: 'db' }
      )
    ).toBe(true);
    expect(
      restoreRequestIsRetarget(
        {
          databaseTarget: {
            client: 'docker',
            container: 'db',
          },
        },
        { ...database, dbClient: 'docker', dbContainer: 'db' }
      )
    ).toBe(false);
  });
});
