import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restore-record-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

/** Mutable stub behaviour for the four restore pipelines. */
type StubMode = 'success' | 'failure' | 'hang' | 'recall';
const stub = {
  mode: 'success' as StubMode,
  targetPath: '/srv/app-restore-20261212-1504',
  log: 'restored 3 files',
  error: 'permission denied',
  lastDatabaseOptions: undefined as Record<string, unknown> | undefined,
};

type StubRestoreOptions = {
  signal?: AbortSignal;
  onLog?: (text: string) => void;
  onPhase?: (phase: string) => void;
};

function waitForAbort(signal?: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function runStub(options?: StubRestoreOptions): Promise<void> {
  options?.onPhase?.('restoring');
  options?.onLog?.('Restoring path…\n');
  if (stub.mode === 'hang') {
    await waitForAbort(options?.signal);
  }
  if (stub.mode === 'recall') {
    throw new PeerRecallPendingError('recall-wait-1');
  }
  if (stub.mode === 'failure') throw new Error(stub.error);
}

mock.module('@/lib/db', () => ({ db: testDb }));
mock.module('@/lib/backup', () => {
  const run = async (_id: string, options?: StubRestoreOptions) => {
    await runStub(options);
    return { targetPath: stub.targetPath, log: stub.log };
  };
  return {
    restorePathBackup: run,
    restoreGitRepoBackup: run,
    restoreDatabaseBackup: async (
      _id: string,
      options?: StubRestoreOptions & Record<string, unknown>
    ) => {
      await runStub(options);
      stub.lastDatabaseOptions = options as Record<string, unknown>;
      return { database: 'app', log: stub.log };
    },
    restoreDockerVolumeBackup: async (_id: string, options?: StubRestoreOptions) => {
      await runStub(options);
      return { volumeName: 'data', log: stub.log };
    },
  };
});

const { runMigration } = await import('@/lib/db/migrate');
const { POST } = await import('@/app/api/history/[id]/restore/route');
const { GET: getRestore } = await import('@/app/api/restores/[id]/route');
const { POST: cancelRestoreRoute } = await import(
  '@/app/api/restores/[id]/cancel/route'
);
const { restoreHistoryOp, cancelRestoreOp } = await import('@/lib/mcp/operations');
const {
  getPendingRestoreResult,
  resetPendingRestoreResultsForTests,
} = await import('@/lib/backup/restore-runs');
const {
  beginLiveRun,
  appendLiveLog,
  clearLiveLog,
  resetLiveLogForTests,
} = await import('@/lib/events/run-live-log');
const { backupConfigs, backupHistory, restoreRuns } = schema;

function post(id: string, body: unknown, wait = true): NextRequest {
  return new NextRequest(
    `http://127.0.0.1/api/history/${id}/restore${wait ? '?wait=1' : ''}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
}

async function restoreRows() {
  const result = await client.execute(
    'SELECT * FROM restore_runs ORDER BY start_time, id'
  );
  return result.rows as Array<Record<string, unknown>>;
}

async function waitForRestoreRow(
  predicate: (rows: Array<Record<string, unknown>>) => boolean
): Promise<Array<Record<string, unknown>>> {
  let rows = await restoreRows();
  for (let i = 0; i < 80 && !predicate(rows); i += 1) {
    await Bun.sleep(10);
    rows = await restoreRows();
  }
  return rows;
}

async function finishRow(id: string, status: 'success' | 'failed'): Promise<void> {
  await client.execute({
    sql: 'UPDATE restore_runs SET status = ?, end_time = start_time WHERE id = ?',
    args: [status, id],
  });
}

beforeAll(async () => {
  await runMigration();
  await testDb.insert(backupConfigs).values({
    id: 'cfg-restore',
    name: 'App files',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/app',
    destinationKind: 'local',
    destinationPath: '/backups/app',
    schedule: '0 3 * * *',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await testDb.insert(backupHistory).values([
    {
      id: 'h-route',
      configId: 'cfg-restore',
      status: 'success',
      startTime: new Date(),
      endTime: new Date(),
      artifactPath: '/backups/app',
      configSnapshot: JSON.stringify({
        version: 1,
        capturedAt: new Date().toISOString(),
        sourceKind: 'local',
        sourceType: 'path',
        serverId: null,
        sourceS3ProfileId: null,
        sourceGitRepoId: null,
        sourcePath: '/srv/app',
        dbEngine: null,
        dbName: null,
        volumeName: null,
        destinationKind: 'local',
        destinationServerId: null,
        destinationS3ProfileId: null,
        destinationPeerId: null,
        destinationPath: '/backups/app',
        enableEncryption: false,
        enableVersioning: false,
      }),
    },
    {
      id: 'h-mcp',
      configId: 'cfg-restore',
      status: 'success',
      startTime: new Date(),
      endTime: new Date(),
      artifactPath: '/backups/app',
    },
  ]);
  await testDb.insert(backupConfigs).values({
    id: 'cfg-db',
    name: 'DB',
    sourceKind: 'local',
    sourceType: 'database',
    sourcePath: 'app',
    dbEngine: 'postgres',
    dbClient: 'native',
    dbHost: '127.0.0.1',
    dbPort: 5432,
    dbUser: 'app',
    dbPassword: 'old-password',
    destinationKind: 'local',
    destinationPath: '/backups/db',
    schedule: '0 3 * * *',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await testDb.insert(backupHistory).values({
    id: 'h-mcp-db',
    configId: 'cfg-db',
    status: 'success',
    startTime: new Date(),
    endTime: new Date(),
    artifactPath: '/backups/db/app.sql.gz',
  });
});

beforeEach(async () => {
  stub.mode = 'success';
  stub.lastDatabaseOptions = undefined;
  resetPendingRestoreResultsForTests();
  resetLiveLogForTests();
  await client.execute('DELETE FROM restore_runs');
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  resetPendingRestoreResultsForTests();
  resetLiveLogForTests();
  client.close();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  await fs.rm(dir, { recursive: true, force: true });
});

describe('POST /api/history/[id]/restore records the attempt', () => {
  test('success returns restoreId and stores target + log', async () => {
    const res = await POST(
      post('h-route', {
        confirm: true,
        targetPath: stub.targetPath,
        allowRetarget: true,
      }),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success?: boolean;
      restoreId?: string;
      targetPath?: string;
    };
    expect(body.success).toBe(true);
    expect(body.targetPath).toBe(stub.targetPath);
    expect(body.restoreId).toBeTruthy();

    const rows = await restoreRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(body.restoreId);
    expect(rows[0]?.status).toBe('success');
    expect(rows[0]?.history_id).toBe('h-route');
    expect(rows[0]?.config_id).toBe('cfg-restore');
    expect(rows[0]?.source_type).toBe('path');
    expect(rows[0]?.triggered_by).toBe('session');
    expect(rows[0]?.log_output).toBe(stub.log);
    expect(JSON.parse(String(rows[0]?.target_summary))).toMatchObject({
      hostKind: 'local',
      path: stub.targetPath,
      retargeted: true,
    });
  });

  test('failure records the error and keeps the HTTP status', async () => {
    stub.mode = 'failure';
    const res = await POST(
      post('h-route', { confirm: true, targetPath: stub.targetPath }),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toBe(stub.error);

    const rows = await restoreRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('failed');
    expect(rows[0]?.error_message).toBe(stub.error);
  });

  test('async default returns 202 with restoreId and finishes the row in background', async () => {
    const res = await POST(
      post(
        'h-route',
        { confirm: true, targetPath: stub.targetPath, allowRetarget: true },
        false
      ),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      restoreId?: string;
      status?: string;
      success?: boolean;
    };
    expect(body.status).toBe('running');
    expect(body.restoreId).toBeTruthy();
    expect(body.success).toBeUndefined();

    let rows = await restoreRows();
    for (let i = 0; i < 40 && rows[0]?.status === 'running'; i += 1) {
      await Bun.sleep(10);
      rows = await restoreRows();
    }
    expect(rows[0]?.id).toBe(body.restoreId);
    expect(rows[0]?.status).toBe('success');
    expect(rows[0]?.log_output).toBe(stub.log);
  });

  test('body wait:true keeps the synchronous response', async () => {
    const res = await POST(
      post(
        'h-route',
        { confirm: true, targetPath: stub.targetPath, wait: true },
        false
      ),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success?: boolean; restoreId?: string };
    expect(body.success).toBe(true);
    expect(body.restoreId).toBeTruthy();
  });

  test('cancel aborts the job signal and leaves a failed row with Cancelled by user', async () => {
    stub.mode = 'hang';
    const res = await POST(
      post(
        'h-route',
        { confirm: true, targetPath: stub.targetPath, allowRetarget: true },
        false
      ),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(202);
    const { restoreId } = (await res.json()) as { restoreId: string };

    const cancelRes = await cancelRestoreRoute(
      new NextRequest(
        `http://127.0.0.1/api/restores/${restoreId}/cancel`,
        { method: 'POST' }
      ),
      { params: Promise.resolve({ id: restoreId }) }
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ cancelled: true });

    let rows = await restoreRows();
    for (let i = 0; i < 40 && rows[0]?.status === 'running'; i += 1) {
      await Bun.sleep(10);
      rows = await restoreRows();
    }
    expect(rows[0]?.status).toBe('failed');
    expect(rows[0]?.error_message).toBe('Cancelled by user');
    expect(String(rows[0]?.log_output)).toMatch(/partially modified/i);
    expect(String(rows[0]?.log_output)).toMatch(/Restoring path/);
  });

  test('cancel returns 404 for unknown/not-active rows and 409 for finished rows', async () => {
    const unknown = await cancelRestoreRoute(
      new NextRequest('http://127.0.0.1/api/restores/nope/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(unknown.status).toBe(404);

    // A running row with no registered controller in this process is 404.
    await testDb.insert(restoreRuns).values({
      id: 'restore-stale',
      historyId: 'h-route',
      configId: 'cfg-restore',
      sourceType: 'path',
      targetSummary: '{}',
      startTime: new Date(),
      status: 'running',
      triggeredBy: 'session',
    });
    const stale = await cancelRestoreRoute(
      new NextRequest('http://127.0.0.1/api/restores/restore-stale/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'restore-stale' }) }
    );
    expect(stale.status).toBe(404);

    await finishRow('restore-stale', 'success');
    const done = await cancelRestoreRoute(
      new NextRequest('http://127.0.0.1/api/restores/restore-stale/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'restore-stale' }) }
    );
    expect(done.status).toBe(409);
  });

  test('pending Bro recall drops the row and GET reports waiting from memory', async () => {
    stub.mode = 'recall';
    const res = await POST(
      post(
        'h-route',
        { confirm: true, targetPath: stub.targetPath, allowRetarget: true },
        false
      ),
      { params: Promise.resolve({ id: 'h-route' }) }
    );
    expect(res.status).toBe(202);
    const { restoreId } = (await res.json()) as { restoreId: string };

    let rows = await restoreRows();
    for (let i = 0; i < 40 && rows.length > 0; i += 1) {
      await Bun.sleep(10);
      rows = await restoreRows();
    }
    expect(rows).toHaveLength(0);
    expect(getPendingRestoreResult(restoreId)).not.toBeNull();

    const detail = await getRestore(
      new NextRequest(`http://127.0.0.1/api/restores/${restoreId}`),
      { params: Promise.resolve({ id: restoreId }) }
    );
    expect(detail.status).toBe(200);
    const body = (await detail.json()) as Record<string, unknown>;
    expect(body.status).toBe('waiting');
    expect(body.recallId).toBe('recall-wait-1');
    expect(String(body.message)).toMatch(/Waiting for your friend/);
    expect(body.id).toBe(restoreId);
  });

  test('GET detail serves the live log buffer while the row is running', async () => {
    const id = 'restore-live';
    await testDb.insert(restoreRuns).values({
      id,
      historyId: 'h-route',
      configId: 'cfg-restore',
      sourceType: 'path',
      targetSummary: '{}',
      startTime: new Date(),
      status: 'running',
      triggeredBy: 'session',
    });
    beginLiveRun('restore', id, 'cfg-restore');
    appendLiveLog('restore', id, 'downloading artifact…\n', 'cfg-restore');
    try {
      const detail = await getRestore(
        new NextRequest(`http://127.0.0.1/api/restores/${id}`),
        { params: Promise.resolve({ id }) }
      );
      expect(detail.status).toBe(200);
      const body = (await detail.json()) as Record<string, unknown>;
      expect(body.liveLog).toBe(true);
      expect(body.logOutput).toBe('downloading artifact…\n');
    } finally {
      clearLiveLog('restore', id);
    }
  });
});

describe('MCP restore_history records the attempt', () => {
  test('stores triggered_by=mcp and the merged target', async () => {
    const result = await restoreHistoryOp(
      { canRemoteExec: true, canWrite: true, via: 'session' },
      'h-mcp',
      true,
      { targetPath: stub.targetPath }
    );
    const text = result.content[0]?.text ?? '{}';
    const body = JSON.parse(text) as {
      success?: boolean;
      restoreId?: string;
      targetPath?: string;
    };
    expect(body.success).toBe(true);
    expect(body.targetPath).toBe(stub.targetPath);

    const rows = await restoreRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(body.restoreId);
    expect(rows[0]?.triggered_by).toBe('mcp');
    expect(rows[0]?.status).toBe('success');
  });

  test('wait:false returns restoreId immediately and the row finishes in background', async () => {
    const ctx = { canRemoteExec: true, canWrite: true, via: 'session' as const };
    const result = await restoreHistoryOp(ctx, 'h-mcp', true, {
      targetPath: stub.targetPath,
      wait: false,
    });
    const text = result.content[0]?.text ?? '{}';
    const body = JSON.parse(text) as { restoreId?: string; status?: string };
    expect(body.status).toBe('running');
    expect(body.restoreId).toBeTruthy();

    const rows = await waitForRestoreRow(
      (current) =>
        current.length === 1 && current[0]?.status === 'success'
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(body.restoreId);
    expect(rows[0]?.status).toBe('success');
    expect(rows[0]?.triggered_by).toBe('mcp');
  });

  test('cancelRestoreOp aborts an active restore and the row ends failed', async () => {
    stub.mode = 'hang';
    const ctx = { canRemoteExec: true, canWrite: true, via: 'session' as const };
    const started = await restoreHistoryOp(ctx, 'h-mcp', true, {
      targetPath: stub.targetPath,
      wait: false,
    });
    const body = JSON.parse(started.content[0]?.text ?? '{}') as {
      restoreId?: string;
    };
    expect(body.restoreId).toBeTruthy();

    const cancel = await cancelRestoreOp(ctx, body.restoreId as string);
    const cancelBody = JSON.parse(cancel.content[0]?.text ?? '{}') as {
      success?: boolean;
      isError?: boolean;
    };
    expect(cancelBody.isError).toBeUndefined();
    expect(cancelBody.success).toBe(true);

    const rows = await waitForRestoreRow(
      (current) =>
        current.length === 1 && current[0]?.status === 'failed'
    );
    expect(rows[0]?.error_message).toBe('Cancelled by user');
  });

  test('forwards databaseTarget/createDatabase and keeps the password out of the summary', async () => {
    const ctx = { canRemoteExec: true, canWrite: true, via: 'session' as const };
    const result = await restoreHistoryOp(ctx, 'h-mcp-db', true, {
      databaseTarget: { host: 'db2', port: 5433, user: 'newuser', password: 'secret' },
      createDatabase: true,
    });
    const body = JSON.parse(result.content[0]?.text ?? '{}') as {
      success?: boolean;
      isError?: boolean;
    };
    expect(body.isError).toBeUndefined();
    expect(body.success).toBe(true);
    expect(stub.lastDatabaseOptions?.createDatabase).toBe(true);
    expect(stub.lastDatabaseOptions?.databaseTarget).toEqual({
      host: 'db2',
      port: 5433,
      user: 'newuser',
      password: 'secret',
    });
    const rows = await restoreRows();
    expect(rows).toHaveLength(1);
    const summary = String(rows[0]?.target_summary ?? '');
    expect(summary).toContain('"databaseHost":"db2"');
    expect(summary).toContain('"databaseUser":"newuser"');
    expect(summary).not.toContain('secret');
  });

  test('rejects databaseTarget/createDatabase for non-database runs', async () => {
    const ctx = { canRemoteExec: true, canWrite: true, via: 'session' as const };
    for (const options of [
      { databaseTarget: { host: 'db2' } },
      { createDatabase: true },
    ]) {
      const result = await restoreHistoryOp(ctx, 'h-mcp', true, options);
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text ?? '').toContain(
        'only supported for database restores'
      );
    }
    expect(await restoreRows()).toHaveLength(0);
  });
});
