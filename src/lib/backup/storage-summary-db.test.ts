import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as schema from '@/lib/db/schema';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-storage-summary-db-'));
const dbClient = createClient({ url: `file:${path.join(root, 'data.db')}` });
const testDb = drizzle(dbClient, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));

// Cache-busted imports keep this file bound to its own test DB in a
// non-isolated `bun test` run (CI's Alpine job loads without --isolate).
const stamp = Date.now();
const { runMigration } = await import(`../db/migrate.ts?summary-db=${stamp}`);
const storage = await import(`./storage-stats.ts?summary-db=${stamp}`);

afterAll(async () => {
  dbClient.close();
  await fs.rm(root, { recursive: true, force: true });
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
});

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  await testDb.delete(schema.backupHistory);
  await testDb.delete(schema.backupConfigs);
});

async function insertConfig(id: string) {
  await testDb.insert(schema.backupConfigs).values({
    id,
    name: `Backup ${id}`,
    sourcePath: '/srv/source',
    destinationPath: '/srv/app',
    schedule: '0 0 * * *',
    destinationKind: 'server',
  });
}

async function insertHistory(
  id: string,
  configId: string,
  values: Partial<typeof schema.backupHistory.$inferInsert> & {
    startTime: Date;
  }
) {
  await testDb.insert(schema.backupHistory).values({
    id,
    configId,
    status: 'success',
    ...values,
  });
}

describe('migration: backup_history.artifact_size', () => {
  test('adds a nullable artifact_size column', async () => {
    const result = await dbClient.execute('PRAGMA table_info(backup_history)');
    const column = result.rows.find((row) => row.name === 'artifact_size');
    expect(column).toBeDefined();
    expect(Number(column?.notnull ?? 1)).toBe(0);
  });
});

describe('remote destination summary from real history rows', () => {
  test('counts live artifacts with artifact_size, dedupes paths and excludes removed/failed rows', async () => {
    await insertConfig('cfg-1');
    await insertConfig('cfg-2');
    await insertHistory('old', 'cfg-1', {
      startTime: new Date('2026-08-01T10:00:00Z'),
      endTime: new Date('2026-08-01T10:01:00Z'),
      artifactPath: '/srv/app/db.sql.gz',
      artifactSize: 100,
      totalSize: 100,
    });
    await insertHistory('new', 'cfg-1', {
      startTime: new Date('2026-08-03T10:00:00Z'),
      endTime: new Date('2026-08-03T10:01:00Z'),
      artifactPath: '/srv/app/db.sql.gz',
      artifactSize: 500,
      totalSize: 500,
    });
    await insertHistory('legacy', 'cfg-1', {
      startTime: new Date('2026-08-02T10:00:00Z'),
      endTime: new Date('2026-08-02T10:01:00Z'),
      artifactPath: '/srv/app/legacy.sql.gz',
      artifactSize: null,
      totalSize: 300,
    });
    await insertHistory('removed', 'cfg-1', {
      startTime: new Date('2026-08-04T10:00:00Z'),
      endTime: new Date('2026-08-04T10:01:00Z'),
      artifactPath: '/srv/app/removed.sql.gz',
      artifactSize: 70,
      totalSize: 70,
      artifactRemoved: true,
    });
    await insertHistory('failed', 'cfg-1', {
      status: 'failed',
      startTime: new Date('2026-08-04T11:00:00Z'),
      endTime: new Date('2026-08-04T11:01:00Z'),
      artifactPath: '/srv/app/failed.sql.gz',
      artifactSize: 80,
      totalSize: 80,
    });
    await insertHistory('null-path', 'cfg-1', {
      startTime: new Date('2026-08-04T12:00:00Z'),
      endTime: new Date('2026-08-04T12:01:00Z'),
      artifactPath: null,
      artifactSize: 90,
      totalSize: 90,
    });
    await insertHistory('other-config', 'cfg-2', {
      startTime: new Date('2026-08-05T10:00:00Z'),
      endTime: new Date('2026-08-05T10:01:00Z'),
      artifactPath: '/srv/app/other.sql.gz',
      artifactSize: 999,
      totalSize: 999,
    });

    const summary = await storage.getBackupDestinationSummary({
      configId: 'cfg-1',
      destinationPath: '/srv/app',
      destinationKind: 'server',
      destinationServerId: 'srv-1',
      destinationServerName: 'vps',
    });

    expect(summary.source).toBe('history');
    expect(summary.remote).toBe(true);
    expect(summary.totalBytes).toBe(800);
    expect(summary.fileCount).toBe(2);
    expect(summary.estimated).toBe(true);
    expect(summary.lastModified).toBe('2026-08-03T10:01:00.000Z');
    expect(summary.topLevel.map((entry) => entry.name)).toEqual([
      'db.sql.gz',
      'legacy.sql.gz',
    ]);
  });

  test('dedup rows drive logical bytes; injected pack sizes fill unique bytes', async () => {
    await insertConfig('cfg-dedup');
    await insertHistory('d1', 'cfg-dedup', {
      startTime: new Date('2026-08-01T10:00:00Z'),
      endTime: new Date('2026-08-01T10:01:00Z'),
      artifactPath: '/srv/app/2026-08-01_10-00-00/app.tar.gz.chunks.json',
      artifactSize: 200,
      totalSize: 1000,
      configSnapshot: JSON.stringify({ version: 1, enableDedup: true }),
    });
    await insertHistory('d2', 'cfg-dedup', {
      startTime: new Date('2026-08-02T10:00:00Z'),
      endTime: new Date('2026-08-02T10:01:00Z'),
      artifactPath: '/srv/app/2026-08-02_10-00-00/app.tar.gz.chunks.json',
      artifactSize: 300,
      totalSize: 3000,
      configSnapshot: JSON.stringify({ version: 1, enableDedup: true }),
    });

    const summary = await storage.getBackupDestinationSummary(
      {
        configId: 'cfg-dedup',
        destinationPath: '/srv/app',
        destinationKind: 'server',
        destinationServerId: 'srv-1',
      },
      { measureDedupPacks: async () => ({ bytes: 500, packCount: 3 }) }
    );

    expect(summary.totalBytes).toBe(500);
    expect(summary.versioning.versionCount).toBe(2);
    expect(summary.dedup).toEqual({
      uniqueBytes: 500,
      logicalBytes: 4000,
      ratio: 8,
      packCount: 3,
    });
  });
});
