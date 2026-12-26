/**
 * A run that is still executing blocks everything that would touch its backup,
 * however long it takes. Before, a `running` row older than 6 h counted as
 * abandoned: a second run started next to the first and its garbage collection
 * deleted packs the first one was still using.
 */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { acquireRunControl, type RunControlHandle } from './run-control';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-long-runs-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

// Fresh copies bound to this file's database (module mocks are process-wide).
const bust = `long-runs=${Date.now()}`;
const { runMigration } = await import(`../db/migrate.ts?${bust}`);
const locks = await import(`./concurrent-run.ts?${bust}`);
const latest = await import(`./latest-run.ts?${bust}`);
const { markStaleRunningBackups } = await import(`./mark-stale-running.ts?${bust}`);
const queue = await import(`../scheduler/run-queue-service.ts?${bust}`);

const DAY = 24 * 60 * 60 * 1000;
const PARENT = 'long-parent';
const COPY = 'long-copy';
const RUN = 'long-run-history';
let control: RunControlHandle | null = null;

beforeAll(async () => {
  await runMigration();
  for (const [id, copyOfConfigId] of [[PARENT, null], [COPY, PARENT]] as const) {
    await testDb.insert(schema.backupConfigs).values({
      id,
      name: id,
      copyOfConfigId,
      sourcePath: '/tmp/source',
      destinationPath: `/tmp/${id}`,
      schedule: '0 0 * * *',
    });
  }
});

async function startedTwoDaysAgo(configId: string) {
  await testDb.insert(schema.backupHistory).values({
    id: RUN,
    configId,
    status: 'running',
    startTime: new Date(Date.now() - 2 * DAY),
  });
  control = acquireRunControl(RUN);
}

afterEach(async () => {
  control?.finish();
  control = null;
  await testDb.delete(schema.backupHistory);
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('a live run older than 6 hours', () => {
  test('refuses another run, a restore and a repair', async () => {
    await startedTwoDaysAgo(PARENT);
    await expect(locks.assertCanStartBackup(PARENT)).rejects.toThrow(/already running/i);
    await expect(
      locks.beginRestore({ configId: PARENT, historyId: 'other' })
    ).rejects.toThrow();
    await expect(
      locks.beginStoreRepair({ configId: PARENT, repairId: 'repair-1' })
    ).rejects.toThrow();
  });

  test('of a linked copy keeps its parent from starting', async () => {
    await startedTwoDaysAgo(COPY);
    const { assertLinkedCopiesIdle } = await import(`./linked-copy-runner.ts?${bust}`);
    await expect(assertLinkedCopiesIdle(PARENT)).rejects.toThrow();
  });

  test('occupies a queue slot and is reported as live', async () => {
    await startedTwoDaysAgo(PARENT);
    expect(await queue.countActiveRunningRuns([])).toBe(1);
    expect((await latest.getLatestRun(PARENT))?.live).toBe(true);
  });

  test('is not marked failed by the stale cleanup', async () => {
    await startedTwoDaysAgo(PARENT);
    await markStaleRunningBackups();
    const row = await testDb.query.backupHistory.findFirst({
      where: eq(schema.backupHistory.id, RUN),
    });
    expect(row?.status).toBe('running');
  });

  test('an abandoned row of the same age still blocks nothing', async () => {
    await startedTwoDaysAgo(PARENT);
    control?.finish();
    await locks.assertCanStartBackup(PARENT);
    expect(await queue.countActiveRunningRuns([])).toBe(0);
    expect((await latest.getLatestRun(PARENT))?.live).toBe(false);
  });
});

test('listLastSuccessEndByConfig ignores failed runs and other backups', async () => {
  const end = (hour: number) => new Date(Date.UTC(2026, 7, 13, hour));
  await testDb.insert(schema.backupHistory).values([
    { id: 's1', configId: PARENT, status: 'success', startTime: end(1), endTime: end(2) },
    { id: 's2', configId: PARENT, status: 'success', startTime: end(3), endTime: end(4) },
    { id: 'f1', configId: PARENT, status: 'failed', startTime: end(5), endTime: end(6) },
    { id: 'f2', configId: COPY, status: 'failed', startTime: end(5), endTime: end(6) },
  ]);
  expect(await latest.listLastSuccessEndByConfig()).toEqual(new Map([[PARENT, end(4)]]));
  expect(await latest.listLastSuccessEndByConfig([COPY])).toEqual(new Map());
});
