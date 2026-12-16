import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-history-retry-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

const realNotify = { ...(await import('@/lib/notify/failure-webhook')) }; // copy: Bun patches the live namespace when mocked
const notifyCalls: Array<{
  historyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  retryAttempts?: number;
}> = [];

mock.module('@/lib/db', () => ({ db: testDb }));
mock.module('@/lib/notify/failure-webhook', () => ({
  ...realNotify,
  notifyBackupFailure: async (input: {
    historyId: string;
    errorMessage: string;
    configId?: string | null;
    backupName?: string | null;
    retryAttempts?: number;
  }) => {
    notifyCalls.push(input);
  },
}));

const { runMigration } = await import('../db/migrate');
// Bun module mocks are process-wide and a module keeps the bindings it was
// first loaded with. In a non-isolated run (CI's Alpine image) an earlier file
// may already have loaded ./history against another DB or webhook stub, so
// load a fresh copy bound to this file's test DB and notify mock.
const history = await import(`./history.ts?history-retry=${Date.now()}`);
const defer = await import('./failure-notify-defer');

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

let seq = 0;
async function createConfig(): Promise<string> {
  seq += 1;
  const id = `cfg-${seq}`;
  await testDb.insert(schema.backupConfigs).values({
    id,
    name: `Backup ${id}`,
    sourcePath: '/tmp/source',
    destinationPath: '/tmp/destination',
    schedule: '0 0 * * *',
  });
  return id;
}

async function insertHistoryRow(
  configId: string,
  options: {
    id: string;
    status?: 'running' | 'success' | 'failed';
    startTime: Date;
    retryState?: 'pending' | 'scheduled' | 'recovered' | 'exhausted' | null;
    retryAt?: Date | null;
    errorMessage?: string | null;
  }
): Promise<void> {
  await testDb.insert(schema.backupHistory).values({
    id: options.id,
    configId,
    startTime: options.startTime,
    status: options.status ?? 'running',
    retryState: options.retryState ?? null,
    retryAt: options.retryAt ?? null,
    errorMessage: options.errorMessage ?? null,
  });
}

async function getRow(id: string) {
  return testDb.query.backupHistory.findFirst({
    where: eq(schema.backupHistory.id, id),
    columns: {
      status: true,
      retryState: true,
      retryAt: true,
      retryAttempt: true,
      recoveredByHistoryId: true,
    },
  });
}

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  notifyCalls.length = 0;
  defer.resetFailureNotificationDeferralsForTests();
  await testDb.delete(schema.backupHistory);
  await testDb.delete(schema.backupConfigs);
});

afterAll(async () => {
  defer.resetFailureNotificationDeferralsForTests();
  mock.module('@/lib/db', () => realDb);
  mock.module('@/lib/notify/failure-webhook', () => realNotify);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('createBackupHistoryEntry retry attempt', () => {
  test('persists the retry number on retry runs and leaves it null otherwise', async () => {
    const configId = await createConfig();
    const retryRow = await history.createBackupHistoryEntry(configId, {
      backupName: 'Nightly',
      retryAttempt: 2,
    });
    const originalRow = await history.createBackupHistoryEntry(configId, {
      backupName: 'Nightly',
    });

    expect((await getRow(retryRow.id))?.retryAttempt).toBe(2);
    expect((await getRow(originalRow.id))?.retryAttempt).toBeNull();
  });
});

describe('updateBackupHistoryFailure retry deferral', () => {
  test('deferred failure writes pending without webhook; a later non-deferred failure exhausts it silently', async () => {
    const configId = await createConfig();
    const base = Date.now();
    await insertHistoryRow(configId, {
      id: 'h1',
      startTime: new Date(base - 10_000),
    });

    defer.deferFailureNotification('h1');
    await history.updateBackupHistoryFailure('h1', 'ssh: connection timed out', {
      configId,
      backupName: 'Nightly',
      notify: true,
    });
    defer.clearFailureNotificationDeferral('h1');
    await flush();

    expect(await getRow('h1')).toMatchObject({
      status: 'failed',
      retryState: 'pending',
      retryAt: null,
    });
    expect(notifyCalls).toHaveLength(0);

    await insertHistoryRow(configId, { id: 'h2', startTime: new Date(base) });
    await history.updateBackupHistoryFailure('h2', 'manual failure', {
      configId,
      backupName: 'Nightly',
    });
    await flush();

    expect(await getRow('h2')).toMatchObject({
      status: 'failed',
      retryState: null,
    });
    expect((await getRow('h1'))?.retryState).toBe('exhausted');
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0]).toMatchObject({
      historyId: 'h2',
      errorMessage: 'manual failure',
    });
  });

  test('time-limit cancel is not deferred and alerts immediately', async () => {
    const configId = await createConfig();
    await insertHistoryRow(configId, {
      id: 'timeout',
      startTime: new Date(Date.now() - 5_000),
    });

    defer.deferFailureNotification('timeout');
    await history.updateBackupHistoryFailure(
      'timeout',
      'Cancelled: run exceeded its time limit of 5 min',
      { configId, backupName: 'Nightly', notify: true }
    );
    defer.clearFailureNotificationDeferral('timeout');
    await flush();

    expect((await getRow('timeout'))?.retryState).toBeNull();
    expect(notifyCalls.map((c) => c.historyId)).toEqual(['timeout']);
  });

  test('user cancel stays silent, but still alerts an unresolved earlier deferred failure', async () => {
    const configId = await createConfig();
    const base = Date.now();
    await insertHistoryRow(configId, {
      id: 'old-failed',
      startTime: new Date(base - 20_000),
    });
    defer.deferFailureNotification('old-failed');
    await history.updateBackupHistoryFailure('old-failed', 'transient ssh error', {
      configId,
      backupName: 'Nightly',
    });
    defer.clearFailureNotificationDeferral('old-failed');
    await flush();
    expect(notifyCalls).toHaveLength(0);

    await insertHistoryRow(configId, {
      id: 'cancelled',
      startTime: new Date(base),
    });
    defer.deferFailureNotification('cancelled');
    await history.updateBackupHistoryFailure('cancelled', 'Cancelled by user', {
      configId,
      backupName: 'Nightly',
      notify: false,
    });
    defer.clearFailureNotificationDeferral('cancelled');
    await flush();

    expect((await getRow('cancelled'))?.retryState).toBeNull();
    expect((await getRow('old-failed'))?.retryState).toBe('exhausted');
    expect(notifyCalls.map((c) => c.historyId)).toEqual(['old-failed']);
  });
});

describe('updateBackupHistorySuccess retry recovery', () => {
  test('a successful run recovers earlier pending/scheduled failed rows and links to it', async () => {
    const configId = await createConfig();
    const base = Date.now();
    await insertHistoryRow(configId, {
      id: 'pending-row',
      status: 'failed',
      startTime: new Date(base - 20_000),
      retryState: 'pending',
      errorMessage: 'first failure',
    });
    await insertHistoryRow(configId, {
      id: 'scheduled-row',
      status: 'failed',
      startTime: new Date(base - 10_000),
      retryState: 'scheduled',
      retryAt: new Date(base + 60_000),
      errorMessage: 'second failure',
    });
    await insertHistoryRow(configId, {
      id: 'success-row',
      status: 'running',
      startTime: new Date(base),
    });

    await history.updateBackupHistorySuccess('success-row', {
      fileCount: 2,
      totalSize: 100,
      transferredSize: 100,
      logOutput: 'ok',
    });
    await flush();

    expect(await getRow('success-row')).toMatchObject({
      status: 'success',
      retryState: null,
    });
    for (const id of ['pending-row', 'scheduled-row']) {
      expect(await getRow(id)).toMatchObject({
        status: 'failed',
        retryState: 'recovered',
        retryAt: null,
        recoveredByHistoryId: 'success-row',
      });
    }
    expect(notifyCalls).toHaveLength(0);
  });
});
