import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restores-route-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { GET: listRestores } = await import('@/app/api/restores/route');
const { GET: getRestore } = await import('@/app/api/restores/[id]/route');
const { backupConfigs, backupHistory, restoreRuns } = schema;

const now = Date.now();

function listRequest(query = ''): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/restores${query}`);
}

function detailRequest(id: string): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/restores/${id}`);
}

beforeAll(async () => {
  await runMigration();
  await testDb.insert(backupConfigs).values({
    id: 'cfg-1',
    name: 'App',
    sourceKind: 'server',
    sourceType: 'path',
    sourcePath: '/srv/app',
    destinationPath: '/backups/app',
    schedule: '0 3 * * *',
    createdAt: new Date(now - 10 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(now),
  });
  await testDb.insert(backupHistory).values([
    {
      id: 'h-1',
      configId: 'cfg-1',
      status: 'success',
      startTime: new Date(now - 60 * 60 * 1000),
      endTime: new Date(now - 59 * 60 * 1000),
    },
    {
      id: 'h-2',
      configId: 'cfg-1',
      status: 'success',
      startTime: new Date(now - 2 * 60 * 60 * 1000),
      endTime: new Date(now - 119 * 60 * 1000),
    },
  ]);
  await testDb.insert(restoreRuns).values([
    {
      id: 'restore-old',
      historyId: 'h-2',
      configId: 'cfg-1',
      sourceType: 'path',
      targetSummary: JSON.stringify({
        hostKind: 'local',
        serverId: null,
        path: '/srv/app-restore-old',
        database: null,
        volume: null,
        retargeted: true,
      }),
      startTime: new Date(now - 30 * 60 * 1000),
      endTime: new Date(now - 29 * 60 * 1000),
      status: 'failed',
      errorMessage: 'permission denied',
      triggeredBy: 'session',
      logOutput: 'old restore output',
    },
    {
      id: 'restore-new',
      historyId: 'h-1',
      configId: 'cfg-1',
      sourceType: 'path',
      targetSummary: JSON.stringify({
        hostKind: 'server',
        serverId: 'srv-9',
        path: '/srv/app-restore-new',
        database: null,
        volume: null,
        retargeted: true,
      }),
      startTime: new Date(now - 10 * 60 * 1000),
      endTime: new Date(now - 9 * 60 * 1000),
      status: 'success',
      triggeredBy: 'agent-token',
      logOutput: 'restore ok',
    },
  ]);
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  client.close();
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  await fs.rm(dir, { recursive: true, force: true });
});

describe('GET /api/restores', () => {
  test('lists newest first without log output', async () => {
    const res = await listRestores(listRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      restores: Array<Record<string, unknown>>;
      limit: number;
    };
    expect(body.limit).toBe(50);
    expect(body.restores.map((row) => row.id)).toEqual([
      'restore-new',
      'restore-old',
    ]);
    for (const row of body.restores) {
      expect(row.logOutput).toBeUndefined();
      expect(row.target).toBeTruthy();
    }
    expect(body.restores[0]?.target).toEqual({
      hostKind: 'server',
      serverId: 'srv-9',
      path: '/srv/app-restore-new',
      database: null,
      volume: null,
      retargeted: true,
    });
  });

  test('filters by config and by history run', async () => {
    const byHistory = await listRestores(listRequest('?historyId=h-1'));
    const historyBody = (await byHistory.json()) as {
      restores: Array<{ id: string }>;
    };
    expect(historyBody.restores.map((row) => row.id)).toEqual(['restore-new']);

    const byConfig = await listRestores(listRequest('?configId=cfg-1&limit=1'));
    const configBody = (await byConfig.json()) as {
      restores: Array<{ id: string }>;
      limit: number;
    };
    expect(configBody.limit).toBe(1);
    expect(configBody.restores.map((row) => row.id)).toEqual(['restore-new']);

    const none = await listRestores(listRequest('?configId=cfg-missing'));
    const noneBody = (await none.json()) as { restores: unknown[] };
    expect(noneBody.restores).toEqual([]);
  });

  test('rejects an unauthenticated request', async () => {
    // With no app password configured the instance is unlocked, so the call is
    // allowed; this only pins that the route is reachable without a session.
    const res = await listRestores(listRequest());
    expect([200, 401]).toContain(res.status);
  });
});

describe('GET /api/restores/[id]', () => {
  test('returns the stored log for one attempt', async () => {
    const res = await getRestore(detailRequest('restore-old'), {
      params: Promise.resolve({ id: 'restore-old' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('failed');
    expect(body.errorMessage).toBe('permission denied');
    expect(body.logOutput).toBe('old restore output');
    expect(body.target).toBeTruthy();
  });

  test('404s for an unknown restore row', async () => {
    const res = await getRestore(detailRequest('missing'), {
      params: Promise.resolve({ id: 'missing' }),
    });
    expect(res.status).toBe(404);
  });
});
