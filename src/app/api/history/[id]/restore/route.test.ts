import { describe, expect, mock, test , afterAll} from 'bun:test';
import { Database } from 'bun:sqlite';
import { isChangedArtifactMessage } from '@/lib/backup/changed-artifact-text';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';

process.env.NEXT_RUNTIME = 'nodejs';

type Row = Record<string, unknown> | null;
let historyFixture: Row = null;

const realAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);

mock.module('@/lib/auth', () => ({
  ...realAuth,
  // Middleware authenticated the request; the route checks token permissions.
  resolveAuth: async () => ({ authorized: true, via: 'session' }),
}));

mock.module('@/lib/db', () => ({
  db: {
    query: {
      backupHistory: {
        findFirst: async () => historyFixture,
        findMany: async () => [],
      },
      peerDeletes: { findFirst: async () => null },
      servers: { findFirst: async () => null },
      s3Profiles: { findFirst: async () => null },
      peers: { findFirst: async () => null },
      peerRecalls: { findFirst: async () => null },
    },
    insert: () => ({ values: async () => undefined }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
  },
}));

// Another test file mocks @/lib/backup; make sure the route binds real exports.
const realBackup = await import(
  `../../../../../lib/backup/index.ts?real=${Date.now()}`
);
mock.module('@/lib/backup', () => realBackup);

const { POST } = await import('@/app/api/history/[id]/restore/route');
const { beginRestore, resetRestoreLocksForTests } = await import(
  '@/lib/backup/concurrent-run'
);

function request(id: string, body: unknown): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/history/${id}/restore?wait=1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

afterAll(async () => {
  // Module mocks are process-wide in Bun; restore full copies for later files.
  mock.restore();
  const freshDb = await import(`../../../../../lib/db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  const freshBackup = await import(
    `../../../../../lib/backup/index.ts?real=${Date.now()}`
  );
  mock.module('@/lib/backup', () => freshBackup);
  const freshAuth = await import(`../../../../../lib/auth/index.ts?real=${Date.now()}`);
  mock.module('@/lib/auth', () => freshAuth);
});

describe('POST /api/history/[id]/restore — a file newer than its record', () => {
  test('needs an explicit yes, and a damaged file is refused even then', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-route-changed-'));
    const target = path.join(dir, 'app.db');
    const artifact = path.join(dir, 'app.sqlite.gz');
    const source = path.join(dir, 'source.db');
    try {
      const database = new Database(source, { create: true });
      database.exec('CREATE TABLE t (v TEXT); INSERT INTO t VALUES (\'newer\')');
      database.close();
      const good = gzipSync(await fs.readFile(source));
      await fs.writeFile(artifact, good);
      await fs.writeFile(target, 'current data');
      historyFixture = {
        id: 'h-changed',
        status: 'success',
        artifactPath: artifact,
        artifactSha256: '0'.repeat(64),
        backupConfig: {
          sourceType: 'database',
          sourceKind: 'local',
          sourcePath: target,
          dbName: target,
          dbEngine: 'sqlite',
          dbClient: 'native',
          destinationKind: 'local',
        },
      };
      const restore = async (extra: object) => {
        const res = await POST(
          request('h-changed', { confirm: true, databaseName: target, ...extra }),
          { params: Promise.resolve({ id: 'h-changed' }) }
        );
        return { status: res.status, body: (await res.json()) as { error?: string; log?: string } };
      };

      const refused = await restore({});
      expect(refused.status).toBe(409);
      expect(isChangedArtifactMessage(refused.body.error)).toBe(true);
      expect(refused.body.error).toContain('acceptChangedArtifact=true');
      expect(await fs.readFile(target, 'utf8')).toBe('current data');

      await fs.writeFile(artifact, good.subarray(0, good.length - 20));
      const corrupt = await restore({ acceptChangedArtifact: true });
      expect(corrupt.status).toBe(400);
      expect(corrupt.body.error).toContain('could not be verified');
      expect(isChangedArtifactMessage(corrupt.body.error)).toBe(false);
      expect(await fs.readFile(target, 'utf8')).toBe('current data');

      await fs.writeFile(artifact, good);
      const accepted = await restore({ acceptChangedArtifact: true });
      expect(accepted.body.error).toBeUndefined();
      expect(accepted.status).toBe(200);
      expect(accepted.body.log).toContain('WARNING: app.sqlite.gz');
      const restored = new Database(target, { readonly: true });
      expect(restored.query('SELECT v FROM t').get()).toEqual({ v: 'newer' });
      restored.close();

      const partial = await restore({ acceptChangedArtifact: true, includePaths: ['a'] });
      expect(partial.status).toBe(400);
      expect(partial.body.error).toContain('whole backup');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/history/[id]/restore — sqlite targets', () => {
  test('a sqlite restore may target a filesystem path', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-route-sqlite-'));
    const dbPath = path.join(dir, 'app.db');
    try {
      historyFixture = {
        id: 'h-sqlite',
        status: 'success',
        // Deliberately missing so the restore fails after validation; we only
        // care that it is not rejected as an "Invalid database name".
        artifactPath: path.join(dir, 'missing.sqlite.gz'),
        backupConfig: {
          sourceType: 'database',
          sourceKind: 'local',
          sourcePath: dbPath,
          dbEngine: 'sqlite',
          dbClient: 'native',
          destinationKind: 'local',
        },
      };

      const res = await POST(request('h-sqlite', { confirm: true, databaseName: dbPath }), {
        params: Promise.resolve({ id: 'h-sqlite' }),
      });
      const body = (await res.json()) as { error?: string };

      expect(body.error || '').not.toMatch(/Invalid database name/i);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('non-sqlite databases still reject non-identifier names', async () => {
    historyFixture = {
      id: 'h-pg',
      status: 'success',
      artifactPath: '/tmp/missing.sql.gz',
      backupConfig: {
        sourceType: 'database',
        sourceKind: 'server',
        sourcePath: 'app',
        dbEngine: 'postgres',
        dbClient: 'native',
        destinationKind: 'local',
      },
    };

    const res = await POST(
      request('h-pg', { confirm: true, databaseName: '/etc/passwd' }),
      { params: Promise.resolve({ id: 'h-pg' }) }
    );
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/Invalid database name/i);
  });
});

describe('POST /api/history/[id]/restore — error status codes', () => {
  test('retarget without allowRetarget is a 400, not a 500', async () => {
    historyFixture = {
      id: 'h-retarget',
      status: 'success',
      artifactPath: '/tmp/does-not-matter',
      backupConfig: {
        sourceType: 'path',
        sourceKind: 'server',
        serverId: 's1',
        sourcePath: '/srv/app',
        destinationKind: 'local',
      },
    };

    const res = await POST(
      request('h-retarget', { confirm: true, targetServerId: 's2' }),
      { params: Promise.resolve({ id: 'h-retarget' }) }
    );
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/allowRetarget/i);
  });

  test('git restore without targetPath is a 400', async () => {
    historyFixture = {
      id: 'h-git',
      status: 'success',
      artifactPath: '/tmp/missing-git.tar.gz',
      backupConfig: {
        sourceType: 'git_repo',
        sourceKind: 'git',
        sourcePath: 'git-mirror',
        destinationKind: 'local',
      },
    };

    const res = await POST(request('h-git', { confirm: true }), {
      params: Promise.resolve({ id: 'h-git' }),
    });
    const body = (await res.json()) as { error?: string };

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/targetPath/i);
  });

  test('a concurrent restore of the same history row is a 409', async () => {
    historyFixture = {
      id: 'h-lock',
      status: 'success',
      artifactPath: '/tmp/missing.sql.gz',
      backupConfig: {
        sourceType: 'database',
        sourceKind: 'local',
        sourcePath: 'app',
        dbEngine: 'postgres',
        dbClient: 'native',
        destinationKind: 'local',
      },
    };

    const release = await beginRestore({ historyId: 'h-lock', configId: 'cfg-1' });
    try {
      const res = await POST(request('h-lock', { confirm: true }), {
        params: Promise.resolve({ id: 'h-lock' }),
      });
      const body = (await res.json()) as { error?: string };
      expect(res.status).toBe(409);
      expect(body.error).toMatch(/already running/i);
    } finally {
      release();
      resetRestoreLocksForTests();
    }
  });
});
