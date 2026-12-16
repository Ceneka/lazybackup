import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { buildRestoreSnapshot } from './restore-snapshot';
// Snapshot before mocking: Bun patches a mocked module's namespace in place,
// so restoring the imported namespace would keep the mock for later files.
const realHistory = { ...(await import('./history')) };

// Throwaway SQLite file, isolated from the repo ./data.db (same pattern as
// src/lib/db/indexes.test.ts).
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-linked-copy-skip-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));

// Bun module mocks are process-wide and a module keeps the bindings it was
// first loaded with. In a non-isolated run (CI's Alpine image) an earlier file
// may already have loaded the runner against a stubbed ./history, so load fresh
// copies of history and the runner here, both bound to this file's test DB.
const bust = `linked-copy-skip=${Date.now()}`;
const freshHistory = await import(`./history.ts?${bust}`);
mock.module('./history', () => freshHistory);
mock.module('@/lib/backup/history', () => freshHistory);

const { runMigration } = await import('@/lib/db/migrate');
const { runLinkedCopyNow, LINKED_COPY_PARENT_RUNNING_SKIP_MESSAGE } = await import(
  `./linked-copy-runner.ts?${bust}`
);

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  mock.module('./history', () => realHistory);
  mock.module('@/lib/backup/history', () => realHistory);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const PARENT_ID = 'cfg-parent';
const COPY_ID = 'cfg-copy';
const PARENT_RUN_ID = 'hist-parent-success';

const parentConfig = {
  id: PARENT_ID,
  name: 'Daily web',
  sourceKind: 'local' as const,
  sourceType: 'path' as const,
  sourcePath: '/srv/www',
  destinationKind: 'local' as const,
  destinationPath: '/backups/web',
  schedule: '0 2 * * *',
  enabled: true,
  enableVersioning: false,
};

async function seedConfigs() {
  await testDb.insert(backupConfigs).values(parentConfig);
  await testDb.insert(backupConfigs).values({
    id: COPY_ID,
    name: 'Daily web copy',
    copyOfConfigId: PARENT_ID,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: 'linked-copy',
    destinationKind: 'local',
    destinationPath: '/backups/web-copy',
    schedule: '0 0 1 1 *',
    enabled: true,
    enableVersioning: false,
  });
}

async function seedParentSuccess() {
  await testDb.insert(backupHistory).values({
    id: PARENT_RUN_ID,
    configId: PARENT_ID,
    startTime: new Date('2026-12-12T02:00:00Z'),
    endTime: new Date('2026-12-12T02:05:00Z'),
    status: 'success',
    artifactPath: '/backups/web/2026-12-12_02-00-00',
    configSnapshot: JSON.stringify(buildRestoreSnapshot(parentConfig)),
  });
}

async function copyRows() {
  return testDb.query.backupHistory.findMany({
    where: eq(backupHistory.configId, COPY_ID),
  });
}

beforeAll(async () => {
  await runMigration();
  await seedConfigs();
  await seedParentSuccess();
});

beforeEach(async () => {
  // Keep only the parent success run: each test starts a clean copy.
  await testDb
    .delete(backupHistory)
    .where(eq(backupHistory.status, 'running'));
  await testDb
    .delete(backupHistory)
    .where(eq(backupHistory.configId, COPY_ID));
});

describe('runLinkedCopyNow when the copy cannot start', () => {
  test('parent running again: records a failed run with the merged snapshot', async () => {
    await testDb.insert(backupHistory).values({
      id: 'hist-parent-running',
      configId: PARENT_ID,
      startTime: new Date(),
      status: 'running',
    });

    await expect(
      runLinkedCopyNow(COPY_ID, { parentHistoryId: PARENT_RUN_ID })
    ).rejects.toThrow(/already running|Waiting for/);

    const rows = await copyRows();
    expect(rows).toHaveLength(1);
    const skipped = rows[0]!;
    expect(skipped.status).toBe('failed');
    expect(skipped.errorMessage).toBe(LINKED_COPY_PARENT_RUNNING_SKIP_MESSAGE);
    expect(skipped.artifactPath).toBeNull();
    expect(String(skipped.logOutput)).toContain('Linked copy of "Daily web"');

    // Same snapshot builder as a real copy run: History links the skipped copy
    // to the parent run and keeps the parent source as the restore target.
    const snapshot = JSON.parse(String(skipped.configSnapshot));
    expect(snapshot.parentHistoryId).toBe(PARENT_RUN_ID);
    expect(snapshot.copyOfConfigId).toBe(PARENT_ID);
    expect(snapshot.sourcePath).toBe('/srv/www');
    expect(snapshot.destinationPath).toBe('/backups/web-copy');

    await testDb
      .delete(backupHistory)
      .where(eq(backupHistory.id, 'hist-parent-running'));
  });

  test('copy already running (lock refused): records a failed run too', async () => {
    await testDb.insert(backupHistory).values({
      id: 'hist-copy-running',
      configId: COPY_ID,
      startTime: new Date(),
      status: 'running',
    });

    await expect(
      runLinkedCopyNow(COPY_ID, { parentHistoryId: PARENT_RUN_ID })
    ).rejects.toThrow(/already running/);

    const rows = await copyRows();
    const failed = rows.find((row) => row.status === 'failed');
    expect(failed).toBeDefined();
    expect(failed!.errorMessage).toContain('Skipped: the copy could not start');
    expect(failed!.errorMessage).toContain(
      'The next successful parent run will be copied.'
    );
    expect(failed!.id).not.toBe('hist-copy-running');
  });

  test('a copy that starts normally is not recorded as skipped', async () => {
    // Path parent + local copy destination: executeLinkedCopy rsyncs the parent
    // tree; with the parent tree missing the run fails *after* reserving its
    // row, so the row is owned by the real execution, not the skip recorder.
    const rowsBefore = await copyRows();
    await expect(
      runLinkedCopyNow(COPY_ID, { parentHistoryId: PARENT_RUN_ID })
    ).rejects.toThrow();

    const rowsAfter = await copyRows();
    expect(rowsAfter.length).toBe(rowsBefore.length + 1);
    const latest = rowsAfter.find(
      (row) => !rowsBefore.some((previous) => previous.id === row.id)
    );
    expect(latest?.status).toBe('failed');
    expect(latest?.errorMessage).not.toContain('Skipped: the copy could not start');
  });
});
