import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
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
const stub = {
  mode: 'success' as 'success' | 'failure',
  targetPath: '/srv/app-restore-20261212-1504',
  log: 'restored 3 files',
  error: 'permission denied',
};

mock.module('@/lib/db', () => ({ db: testDb }));
mock.module('@/lib/backup', () => {
  const run = async () => {
    if (stub.mode === 'failure') throw new Error(stub.error);
    return { targetPath: stub.targetPath, log: stub.log };
  };
  return {
    restorePathBackup: run,
    restoreGitRepoBackup: run,
    restoreDatabaseBackup: async () => {
      if (stub.mode === 'failure') throw new Error(stub.error);
      return { database: 'app', log: stub.log };
    },
    restoreDockerVolumeBackup: async () => {
      if (stub.mode === 'failure') throw new Error(stub.error);
      return { volumeName: 'data', log: stub.log };
    },
  };
});

const { runMigration } = await import('@/lib/db/migrate');
const { POST } = await import('@/app/api/history/[id]/restore/route');
const { restoreHistoryOp } = await import('@/lib/mcp/operations');
const { backupConfigs, backupHistory } = schema;

function post(id: string, body: unknown): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/history/${id}/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function restoreRows() {
  const result = await client.execute(
    'SELECT * FROM restore_runs ORDER BY start_time, id'
  );
  return result.rows as Array<Record<string, unknown>>;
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
});

beforeEach(async () => {
  stub.mode = 'success';
  await client.execute('DELETE FROM restore_runs');
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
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
});
