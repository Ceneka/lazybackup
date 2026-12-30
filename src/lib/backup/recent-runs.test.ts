import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { describeRecentRuns, recentRunOutcome } from './recent-runs';
import { RUN_CANCELLED_BY_USER_MESSAGE } from './run-control';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-recent-runs-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));
const bust = `recent-runs=${Date.now()}`;
const { runMigration } = await import(`../db/migrate.ts?${bust}`);
const { listRecentRunsByConfig } = await import(`./latest-run.ts?${bust}`);

beforeAll(async () => {
  await runMigration();
  await testDb.insert(schema.backupConfigs).values(
    ['a', 'b', 'empty'].map((id) => ({
      id,
      name: id,
      sourceKind: 'local' as const,
      destinationKind: 'local' as const,
      sourcePath: '/src',
      destinationPath: `/dst/${id}`,
      schedule: '0 2 * * *',
    }))
  );
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, n));
  await testDb.insert(schema.backupHistory).values([
    ...Array.from({ length: 35 }, (_, n) => ({
      id: `a${n}`,
      configId: 'a',
      status: 'success' as const,
      startTime: at(n),
    })),
    { id: 'b1', configId: 'b', status: 'failed', startTime: at(1), retryState: 'recovered' },
    { id: 'b2', configId: 'b', status: 'success', startTime: at(2), mailboxPending: true },
    { id: 'b3', configId: 'b', status: 'failed', startTime: at(3), errorMessage: 'boom' },
    { id: 'b4', configId: 'b', status: 'success', startTime: at(4), artifactDamage: '{}' },
    { id: 'b5', configId: 'b', status: 'success', startTime: at(5), hasWarnings: true },
  ]);
});
afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('lists the newest runs of each backup, newest first', async () => {
  const runs = await listRecentRunsByConfig(['a', 'b', 'empty']);
  const a = runs.get('a')!;
  expect(a).toHaveLength(30);
  expect(a[0]).toEqual({ id: 'a34', outcome: 'success', startTime: '2026-01-02T10:00:00.000Z' });
  expect(a.at(-1)!.id).toBe('a5');
  expect(runs.get('b')!.map((run: { id: string; outcome: string }) => [run.id, run.outcome])).toEqual([
    ['b5', 'warning'],
    ['b4', 'damaged'],
    ['b3', 'failed'],
    ['b2', 'waiting'],
    ['b1', 'recovered'],
  ]);
  expect(runs.has('empty')).toBe(false);
  expect((await listRecentRunsByConfig([])).size).toBe(0);
});

describe('recentRunOutcome', () => {
  test('an operator cancel is not a failure, a time limit is', () => {
    const outcome = (errorMessage: string) => recentRunOutcome({ status: 'failed', errorMessage });
    expect(outcome(RUN_CANCELLED_BY_USER_MESSAGE)).toBe('cancelled');
    expect(outcome('Cancelled: run exceeded its time limit of 5 min')).toBe('failed');
  });
  test('damage and a pending delivery matter more than a warning', () => {
    const row = { status: 'success', hasWarnings: true } as const;
    expect(recentRunOutcome(row)).toBe('warning');
    expect(recentRunOutcome({ ...row, mailboxPending: true })).toBe('waiting');
    expect(recentRunOutcome({ ...row, damaged: true })).toBe('damaged');
  });
  test('a running row is running whatever else it holds', () => {
    expect(recentRunOutcome({ status: 'running', mailboxPending: true })).toBe('running');
  });
});

test('describes the strip in words', () => {
  const startTime = '2026-01-01T00:00:00.000Z';
  expect(describeRecentRuns([])).toBe('No runs yet');
  expect(
    describeRecentRuns([
      { id: '1', outcome: 'success', startTime },
      { id: '2', outcome: 'failed', startTime },
      { id: '3', outcome: 'success', startTime },
    ])
  ).toBe('Last 3 runs: 2 success; 1 failed');
});
