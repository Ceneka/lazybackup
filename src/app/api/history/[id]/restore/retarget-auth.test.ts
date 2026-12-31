import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { NextRequest } from 'next/server';

process.env.NEXT_RUNTIME = 'nodejs';

type Row = Record<string, unknown> | null;
let historyFixture: Row = null;
let restoreCalls = 0;

const realAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);

// A plain write token: can mutate, has no remote_exec.
mock.module('@/lib/auth', () => ({
  ...realAuth,
  resolvePermissionAuth: async () => ({
    authorized: true,
    via: 'bearer',
    apiToken: { id: 'tok-write', name: 'agent', permissions: [] },
  }),
}));

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      servers: { findFirst: async () => null },
      peerDeletes: { findFirst: async () => null },
    },
    insert: () => ({ values: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
  },
}));

mock.module('@/lib/backup', () => ({
  restorePathBackup: async () => {
    restoreCalls += 1;
    return { targetPath: '/srv/app', log: 'ok' };
  },
  restoreDatabaseBackup: async () => {
    restoreCalls += 1;
    return { database: 'app', log: 'ok' };
  },
  restoreDockerVolumeBackup: async () => {
    restoreCalls += 1;
    return { volumeName: 'appdata', log: 'ok' };
  },
  restoreGitRepoBackup: async () => {
    restoreCalls += 1;
    return { targetPath: '/srv/repo', log: 'ok' };
  },
}));

const { POST } = await import('@/app/api/history/[id]/restore/route');

function request(id: string, body: unknown): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/history/${id}/restore?wait=1`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      authorization: 'Bearer lb_write',
    },
    body: JSON.stringify(body),
  });
}

function pathHistory(): Record<string, unknown> {
  return {
    id: 'h-path',
    status: 'success',
    artifactPath: '/backups/job/tree',
    configSnapshot: null,
    backupConfig: {
      id: 'cfg-1',
      name: 'App',
      sourceKind: 'server',
      sourceType: 'path',
      sourcePath: '/srv/app',
      serverId: 's1',
      destinationKind: 'local',
      destinationPath: '/backups/job',
    },
  };
}

beforeEach(() => {
  historyFixture = pathHistory();
  restoreCalls = 0;
});

afterAll(async () => {
  // Module mocks are process-wide in Bun: restore full copies for later files.
  const freshAuth = await import(
    `../../../../../lib/auth/index.ts?real=${Date.now()}`
  );
  mock.module('@/lib/auth', () => freshAuth);
  const freshDb = await import(`../../../../../lib/db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  const freshBackup = await import(
    `../../../../../lib/backup/index.ts?real=${Date.now()}`
  );
  mock.module('@/lib/backup', () => freshBackup);
});

describe('POST restore retarget permissions (write token without remote_exec)', () => {
  test('a different targetPath is 403 and never runs the restore', async () => {
    const res = await POST(
      request('h-path', { confirm: true, targetPath: '/srv/other' }),
      { params: Promise.resolve({ id: 'h-path' }) }
    );
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(403);
    expect(body.error).toMatch(/remote_exec/);
    expect(restoreCalls).toBe(0);
  });

  test('a different target server is 403', async () => {
    const res = await POST(
      request('h-path', { confirm: true, targetServerId: 's2' }),
      { params: Promise.resolve({ id: 'h-path' }) }
    );

    expect(res.status).toBe(403);
    expect(restoreCalls).toBe(0);
  });

  test('allowRetarget alone is 403', async () => {
    const res = await POST(
      request('h-path', { confirm: true, allowRetarget: true }),
      { params: Promise.resolve({ id: 'h-path' }) }
    );

    expect(res.status).toBe(403);
    expect(restoreCalls).toBe(0);
  });

  test('an in-place restore is allowed and runs', async () => {
    const res = await POST(
      request('h-path', { confirm: true, targetPath: '/srv/app' }),
      { params: Promise.resolve({ id: 'h-path' }) }
    );

    expect(res.status).toBe(200);
    expect(restoreCalls).toBe(1);
  });

  test('a database retarget is 403; in-place is allowed', async () => {
    historyFixture = {
      id: 'h-db',
      status: 'success',
      artifactPath: '/backups/job/app.sql.gz',
      configSnapshot: null,
      backupConfig: {
        id: 'cfg-db',
        name: 'DB',
        sourceKind: 'server',
        sourceType: 'database',
        sourcePath: 'app',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: '127.0.0.1',
        dbUser: 'app',
        serverId: 's1',
        destinationKind: 'local',
        destinationPath: '/backups/job',
      },
    };

    const blocked = await POST(
      request('h-db', { confirm: true, databaseName: 'other' }),
      { params: Promise.resolve({ id: 'h-db' }) }
    );
    expect(blocked.status).toBe(403);
    expect(restoreCalls).toBe(0);

    const allowed = await POST(
      request('h-db', { confirm: true, databaseName: 'app' }),
      { params: Promise.resolve({ id: 'h-db' }) }
    );
    expect(allowed.status).toBe(200);
    expect(restoreCalls).toBe(1);
  });

  test('a database connection change is 403; same connection and createDatabase are allowed', async () => {
    historyFixture = {
      id: 'h-db',
      status: 'success',
      artifactPath: '/backups/job/app.sql.gz',
      configSnapshot: null,
      backupConfig: {
        id: 'cfg-db',
        name: 'DB',
        sourceKind: 'server',
        sourceType: 'database',
        sourcePath: 'app',
        dbEngine: 'postgres',
        dbClient: 'native',
        dbHost: '127.0.0.1',
        dbUser: 'app',
        serverId: 's1',
        destinationKind: 'local',
        destinationPath: '/backups/job',
      },
    };
    const blocked = await POST(
      request('h-db', {
        confirm: true,
        databaseName: 'app',
        databaseTarget: { host: '10.0.0.5' },
      }),
      { params: Promise.resolve({ id: 'h-db' }) }
    );
    expect(blocked.status).toBe(403);
    expect(restoreCalls).toBe(0);

    const same = await POST(
      request('h-db', {
        confirm: true,
        databaseName: 'app_restore_20261231',
        databaseTarget: { host: '127.0.0.1', port: 5433, user: 'app' },
        createDatabase: true,
      }),
      { params: Promise.resolve({ id: 'h-db' }) }
    );
    expect(same.status).toBe(403);

    const allowed = await POST(
      request('h-db', {
        confirm: true,
        databaseName: 'app',
        databaseTarget: { host: '127.0.0.1', user: 'app', port: 5433 },
        createDatabase: true,
      }),
      { params: Promise.resolve({ id: 'h-db' }) }
    );
    expect(allowed.status).toBe(200);
    expect(restoreCalls).toBe(1);
  });

  test('databaseTarget/createDatabase are rejected for non-database and SQLite runs', async () => {
    const pathBlocked = await POST(
      request('h-path', {
        confirm: true,
        databaseTarget: { host: 'db2' },
      }),
      { params: Promise.resolve({ id: 'h-path' }) }
    );
    expect(pathBlocked.status).toBe(400);

    historyFixture = {
      id: 'h-sqlite',
      status: 'success',
      artifactPath: '/backups/job/app.sqlite.gz',
      configSnapshot: null,
      backupConfig: {
        id: 'cfg-sqlite',
        name: 'SQLite',
        sourceKind: 'local',
        sourceType: 'database',
        sourcePath: '/data/app.db',
        dbEngine: 'sqlite',
        dbClient: 'native',
        destinationKind: 'local',
        destinationPath: '/backups/job',
      },
    };
    const createBlocked = await POST(
      request('h-sqlite', { confirm: true, createDatabase: true }),
      { params: Promise.resolve({ id: 'h-sqlite' }) }
    );
    expect(createBlocked.status).toBe(400);
    expect(restoreCalls).toBe(0);
  });
});
