import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import {
  exhaustOlderRetryFailures,
  finalizeHistoryRetryFailure,
  lookupHistoryRetryState,
  markHistoryRetryScheduled,
  reconcileOrphanedRetryFailures,
  recoverRetryFailuresForSuccess,
} from './retry-state';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-retry-state-'));
const dbPath = path.join(dir, 'data.db');
const client = createClient({ url: `file:${dbPath}` });
const db = drizzle(client, { schema });

beforeAll(async () => {
  await client.execute(`
    CREATE TABLE backup_history (
      id text PRIMARY KEY NOT NULL,
      config_id text NOT NULL,
      start_time integer NOT NULL,
      end_time integer,
      status text NOT NULL,
      error_message text,
      retry_state text,
      retry_at integer,
      recovered_by_history_id text
    )
  `);
});

beforeEach(async () => {
  await client.execute('DELETE FROM backup_history');
});

afterAll(async () => {
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function insertRow(options: {
  id: string;
  configId?: string;
  status?: 'running' | 'success' | 'failed';
  startTime: number;
  endTime?: number | null;
  errorMessage?: string | null;
  retryState?: string | null;
  retryAt?: number | null;
  recoveredByHistoryId?: string | null;
}): Promise<void> {
  await client.execute({
    sql: `INSERT INTO backup_history
      (id, config_id, start_time, end_time, status, error_message,
       retry_state, retry_at, recovered_by_history_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      options.id,
      options.configId ?? 'cfg',
      options.startTime,
      options.endTime ?? options.startTime + 60,
      options.status ?? 'failed',
      options.errorMessage ?? 'ssh timeout',
      options.retryState ?? null,
      options.retryAt ?? null,
      options.recoveredByHistoryId ?? null,
    ],
  });
}

async function row(id: string) {
  const result = await client.execute({
    sql: `SELECT id, retry_state, retry_at, recovered_by_history_id
          FROM backup_history WHERE id = ?`,
    args: [id],
  });
  return result.rows[0];
}

describe('retry state helpers', () => {
  test('markHistoryRetryScheduled persists retry_at and updates only active rows', async () => {
    await insertRow({ id: 'h1', startTime: 100, retryState: 'pending' });
    await insertRow({ id: 'h2', startTime: 200, retryState: 'recovered' });

    const retryAt = new Date('2026-12-12T10:10:00.000Z');
    expect(await markHistoryRetryScheduled('h1', retryAt, { database: db })).toBe(true);
    expect(await markHistoryRetryScheduled('h2', retryAt, { database: db })).toBe(false);

    const first = await row('h1');
    expect(first?.retry_state).toBe('scheduled');
    expect(Number(first?.retry_at)).toBe(Math.floor(retryAt.getTime() / 1000));
    expect((await row('h2'))?.retry_state).toBe('recovered');
  });

  test('finalize sets NULL when never retried, exhausted when retries happened, and alerts once', async () => {
    await insertRow({ id: 'never', startTime: 100, retryState: 'pending' });
    await insertRow({ id: 'old', startTime: 200, retryState: 'scheduled' });
    await insertRow({ id: 'retried', startTime: 300, retryState: 'scheduled' });

    const notified: Array<{ historyId: string; retryAttempts?: number }> = [];
    const notifyFailure = async (input: { historyId: string; retryAttempts?: number }) => {
      notified.push(input);
    };

    const first = await finalizeHistoryRetryFailure({
      historyId: 'never',
      configId: 'cfg',
      retryAttempts: 0,
      notify: true,
      database: db,
      notifyFailure,
    });
    expect(first).toEqual({ applied: true, notified: true });
    expect((await row('never'))?.retry_state).toBeNull();
    expect(notified).toHaveLength(1);
    expect(notified[0]?.historyId).toBe('never');

    const second = await finalizeHistoryRetryFailure({
      historyId: 'retried',
      configId: 'cfg',
      errorMessage: 'still down',
      retryAttempts: 2,
      notify: true,
      database: db,
      notifyFailure,
    });
    expect(second).toEqual({ applied: true, notified: true });
    expect((await row('retried'))?.retry_state).toBe('exhausted');
    expect((await row('retried'))?.retry_at).toBeNull();
    // The older scheduled row in the chain is resolved too, without another alert.
    expect((await row('old'))?.retry_state).toBe('exhausted');
    expect(notified).toHaveLength(2);
    expect(notified[1]).toMatchObject({
      historyId: 'retried',
      errorMessage: 'still down',
      retryAttempts: 2,
    });

    // Idempotent: an already exhausted row never alerts a second time.
    const again = await finalizeHistoryRetryFailure({
      historyId: 'retried',
      configId: 'cfg',
      retryAttempts: 2,
      notify: true,
      database: db,
      notifyFailure,
    });
    expect(again).toEqual({ applied: false, notified: false });
    expect(notified).toHaveLength(2);
  });

  test('forceExhausted marks a skipped scheduled retry exhausted', async () => {
    await insertRow({ id: 'h1', startTime: 100, retryState: 'scheduled' });
    const notified: string[] = [];
    await finalizeHistoryRetryFailure({
      historyId: 'h1',
      configId: 'cfg',
      retryAttempts: 0,
      notify: true,
      forceExhausted: true,
      database: db,
      notifyFailure: async (input) => {
        notified.push(input.historyId);
      },
    });
    expect((await row('h1'))?.retry_state).toBe('exhausted');
    expect(notified).toEqual(['h1']);
  });

  test('recoverRetryFailuresForSuccess recovers earlier active rows only', async () => {
    await insertRow({ id: 'pending', startTime: 100, retryState: 'pending' });
    await insertRow({ id: 'scheduled', startTime: 150, retryState: 'scheduled' });
    await insertRow({ id: 'exhausted', startTime: 120, retryState: 'exhausted' });
    await insertRow({ id: 'later', startTime: 300, retryState: 'pending' });
    await insertRow({ id: 'success', startTime: 200, status: 'success' });

    const recovered = await recoverRetryFailuresForSuccess({
      configId: 'cfg',
      successHistoryId: 'success',
      successStartTime: new Date(200 * 1000),
      database: db,
    });
    expect(recovered).toBe(2);

    for (const id of ['pending', 'scheduled']) {
      const r = await row(id);
      expect(r?.retry_state).toBe('recovered');
      expect(r?.recovered_by_history_id).toBe('success');
      expect(r?.retry_at).toBeNull();
    }
    expect((await row('exhausted'))?.retry_state).toBe('exhausted');
    expect((await row('later'))?.retry_state).toBe('pending');
  });

  test('exhaustOlderRetryFailures notifies the newest older row when asked', async () => {
    await insertRow({
      id: 'older',
      startTime: 100,
      retryState: 'scheduled',
      errorMessage: 'first failure',
    });
    await insertRow({
      id: 'newest',
      startTime: 200,
      retryState: 'pending',
      errorMessage: 'latest failure',
    });
    const notified: Array<{ historyId: string; errorMessage: string }> = [];
    const result = await exhaustOlderRetryFailures({
      configId: 'cfg',
      beforeStartTime: new Date(300 * 1000),
      notifyLatest: true,
      database: db,
      notifyFailure: async (input) => {
        notified.push({
          historyId: input.historyId,
          errorMessage: input.errorMessage,
        });
      },
    });
    expect(result).toEqual({ exhausted: 2, notifiedHistoryId: 'newest' });
    expect((await row('older'))?.retry_state).toBe('exhausted');
    expect((await row('newest'))?.retry_state).toBe('exhausted');
    expect(notified).toEqual([
      { historyId: 'newest', errorMessage: 'latest failure' },
    ]);
  });

  test('lookupHistoryRetryState returns state, null or missing', async () => {
    await insertRow({ id: 'h1', startTime: 100, retryState: 'scheduled' });
    await insertRow({ id: 'h2', startTime: 110 });
    expect(await lookupHistoryRetryState('h1', { database: db })).toBe('scheduled');
    expect(await lookupHistoryRetryState('h2', { database: db })).toBeNull();
    expect(await lookupHistoryRetryState('gone', { database: db })).toBe('missing');
  });
});

describe('reconcileOrphanedRetryFailures', () => {
  test('marks active rows exhausted, alerting once per config within 24h, idempotently', async () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const hour = 3600;

    // cfg-a chain: two deferred failures, newest ended 1h ago → one alert.
    await insertRow({
      id: 'a1',
      configId: 'cfg-a',
      startTime: nowSeconds - 4 * hour,
      endTime: nowSeconds - 4 * hour + 10,
      errorMessage: 'first',
      retryState: 'scheduled',
      retryAt: nowSeconds - 3 * hour,
    });
    await insertRow({
      id: 'a2',
      configId: 'cfg-a',
      startTime: nowSeconds - 2 * hour,
      endTime: nowSeconds - hour,
      errorMessage: 'second',
      retryState: 'scheduled',
      retryAt: nowSeconds - 30 * 60,
    });
    // cfg-b: ended 48h ago → exhausted but no alert.
    await insertRow({
      id: 'b1',
      configId: 'cfg-b',
      startTime: nowSeconds - 50 * hour,
      endTime: nowSeconds - 48 * hour,
      retryState: 'pending',
    });
    // Non-active rows are untouched.
    await insertRow({
      id: 'rec',
      configId: 'cfg-c',
      startTime: nowSeconds - hour,
      endTime: nowSeconds - hour + 5,
      retryState: 'recovered',
      recoveredByHistoryId: 'ok',
    });
    await insertRow({
      id: 'plain',
      configId: 'cfg-d',
      startTime: nowSeconds - hour,
      endTime: nowSeconds - hour + 5,
      retryState: null,
    });

    const notified: Array<{
      historyId: string;
      configId?: string | null;
      errorMessage: string;
      retryAttempts?: number;
    }> = [];
    const notifyFailure = async (input: {
      historyId: string;
      configId?: string | null;
      errorMessage: string;
      retryAttempts?: number;
    }) => {
      notified.push(input);
    };

    const first = await reconcileOrphanedRetryFailures({
      database: db,
      now,
      notifyFailure,
    });
    expect(first).toEqual({ marked: 3, notified: 1 });
    expect(notified).toEqual([
      {
        historyId: 'a2',
        configId: 'cfg-a',
        errorMessage: 'second',
        retryAttempts: 1,
      },
    ]);

    for (const id of ['a1', 'a2', 'b1']) {
      const r = await row(id);
      expect(r?.retry_state).toBe('exhausted');
      expect(r?.retry_at).toBeNull();
    }
    expect((await row('rec'))?.retry_state).toBe('recovered');
    expect((await row('rec'))?.recovered_by_history_id).toBe('ok');
    expect((await row('plain'))?.retry_state).toBeNull();

    const second = await reconcileOrphanedRetryFailures({
      database: db,
      now,
      notifyFailure,
    });
    expect(second).toEqual({ marked: 0, notified: 0 });
    expect(notified).toHaveLength(1);
  });
});
