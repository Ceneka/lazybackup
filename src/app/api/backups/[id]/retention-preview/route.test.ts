import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retention-preview-routes-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { GET } = await import('./route');
const { previewRetentionOp } = await import('@/lib/mcp/operations');
const { backupConfigs } = schema;
const { NextRequest } = await import('next/server');

let destinationDir: string;

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  destinationDir = await fs.mkdtemp(path.join(dir, 'versions-'));
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function insertConfig(overrides: Partial<typeof backupConfigs.$inferInsert> = {}) {
  const id = `cfg-${Math.random().toString(36).slice(2, 8)}`;
  await testDb.insert(backupConfigs).values({
    id,
    name: `Preview ${id}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/www',
    destinationKind: 'local',
    destinationPath: destinationDir,
    schedule: '0 2 * * *',
    enabled: true,
    enableVersioning: true,
    versionRetentionMode: 'count',
    versionsToKeep: 5,
    ...overrides,
  });
  return id;
}

async function makeVersionDirs(names: string[]) {
  for (const name of names) {
    await fs.mkdir(path.join(destinationDir, name));
  }
}

function previewRequest(id: string, query = '') {
  return new NextRequest(
    `http://localhost/api/backups/${id}/retention-preview${query}`
  );
}

const VERSIONS = [
  '2026-01-01_00-00-00',
  '2026-01-02_00-00-00',
  '2026-01-03_00-00-00',
  '2026-01-04_00-00-00',
];

describe('GET /api/backups/:id/retention-preview', () => {
  test('returns the stored policy selection without deleting anything', async () => {
    await makeVersionDirs(VERSIONS);
    const id = await insertConfig();

    const response = await GET(previewRequest(id), {
      params: Promise.resolve({ id }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      supported: boolean;
      mode: string;
      keepCount: number;
      deleteCount: number;
      items: Array<{ name: string; keep: boolean }>;
    };
    expect(body.supported).toBe(true);
    expect(body.mode).toBe('count');
    expect(body.keepCount).toBe(4);
    expect(body.deleteCount).toBe(0);
    expect((await fs.readdir(destinationDir)).sort()).toEqual([...VERSIONS].sort());
  });

  test('query overrides preview unsaved values with save-equivalent validation', async () => {
    await makeVersionDirs(VERSIONS);
    const id = await insertConfig();

    const response = await GET(previewRequest(id, '?versionsToKeep=2'), {
      params: Promise.resolve({ id }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      deleteCount: number;
      keepCount: number;
      items: Array<{ name: string; reasons: string[] }>;
    };
    expect(body.keepCount).toBe(2);
    expect(body.deleteCount).toBe(2);
    expect(body.items[0]!.reasons).toContain('within newest 2');
  });

  test('rejects an invalid overridden policy with the save rules', async () => {
    const id = await insertConfig();

    const invalidGfs = await GET(
      previewRequest(
        id,
        '?versionRetentionMode=gfs&gfsKeepDaily=0&gfsKeepWeekly=0&gfsKeepMonthly=0'
      ),
      { params: Promise.resolve({ id }) }
    );
    expect(invalidGfs.status).toBe(400);
    const gfsBody = (await invalidGfs.json()) as { details?: Array<{ message: string }> };
    expect(gfsBody.details?.some((issue) => /Smart retention/.test(issue.message))).toBe(true);

    const invalidBoolean = await GET(
      previewRequest(id, '?enableVersioning=maybe'),
      { params: Promise.resolve({ id }) }
    );
    expect(invalidBoolean.status).toBe(400);

    const invalidNumber = await GET(previewRequest(id, '?versionsToKeep=abc'), {
      params: Promise.resolve({ id }),
    });
    expect(invalidNumber.status).toBe(400);
  });

  test('unsupported destination endpoints answer supported:false, not an error', async () => {
    const id = await insertConfig({
      destinationKind: 'server',
      destinationServerId: null,
    });

    const response = await GET(previewRequest(id), {
      params: Promise.resolve({ id }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { supported: boolean; reason?: string };
    expect(body.supported).toBe(false);
    expect(body.reason).toMatch(/server/i);
  });

  test('unknown backup ids return 404', async () => {
    const response = await GET(previewRequest('does-not-exist'), {
      params: Promise.resolve({ id: 'does-not-exist' }),
    });
    expect(response.status).toBe(404);
  });
});

describe('MCP preview_retention', () => {
  test('read_only tokens can preview with overrides', async () => {
    await makeVersionDirs(VERSIONS);
    const id = await insertConfig();

    const result = await previewRetentionOp(
      { canRemoteExec: false, canWrite: false, via: 'bearer' },
      id,
      { versionsToKeep: 1 }
    );

    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content[0]!.text) as {
      supported: boolean;
      deleteCount: number;
      items: Array<{ keep: boolean }>;
    };
    expect(body.supported).toBe(true);
    expect(body.deleteCount).toBe(3);
    expect(body.items.filter((item) => item.keep)).toHaveLength(1);
  });

  test('invalid overrides are rejected with a readable message', async () => {
    const id = await insertConfig();

    const result = await previewRetentionOp(
      { canRemoteExec: false, canWrite: false, via: 'bearer' },
      id,
      { versionRetentionMode: 'gfs', gfsKeepDaily: 0, gfsKeepWeekly: 0, gfsKeepMonthly: 0 }
    );

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Invalid retention policy/);
  });

  test('unknown ids return an error result', async () => {
    const result = await previewRetentionOp(
      { canRemoteExec: false, canWrite: false, via: 'bearer' },
      'missing',
      {}
    );
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/Backup not found/);
  });
});
