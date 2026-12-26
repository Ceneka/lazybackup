import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import {
  INTERRUPTED_RUN_MESSAGE,
  markInterruptedRunningBackups,
} from './interrupted-runs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-interrupted-runs-'));
const dbPath = path.join(dir, 'data.db');
const client = createClient({ url: `file:${dbPath}` });
const db = drizzle(client, { schema });

afterAll(async () => {
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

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
      retry_attempt integer
    )
  `);
});

async function insertHistoryRow(options: {
  id: string;
  status: 'running' | 'success' | 'failed';
  startTime: number;
  retryAttempt?: number;
}): Promise<void> {
  await client.execute({
    sql: `INSERT INTO backup_history (id, config_id, start_time, status, retry_attempt)
          VALUES (?, 'cfg', ?, ?, ?)`,
    args: [options.id, options.startTime, options.status, options.retryAttempt ?? null],
  });
}

describe('markInterruptedRunningBackups', () => {
  test('fails every running row, fresh or old, and leaves finished runs alone', async () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    const nowSeconds = Math.floor(now.getTime() / 1000);
    await insertHistoryRow({ id: 'fresh', status: 'running', startTime: nowSeconds - 30 });
    await insertHistoryRow({ id: 'old', status: 'running', startTime: nowSeconds - 9 * 3600 });
    await insertHistoryRow({ id: 'done', status: 'success', startTime: nowSeconds - 60 });
    await insertHistoryRow({ id: 'failed', status: 'failed', startTime: nowSeconds - 120 });

    const notified: string[] = [];
    const updated = await markInterruptedRunningBackups({
      database: db,
      now,
      notifyFailure: async (input) => {
        notified.push(`${input.historyId}: ${input.errorMessage}`);
      },
    });

    expect(updated).toBe(2);
    // Runs the scheduler does not own alert right away, once each.
    expect(notified.sort()).toEqual([
      `fresh: ${INTERRUPTED_RUN_MESSAGE}`,
      `old: ${INTERRUPTED_RUN_MESSAGE}`,
    ]);

    const rows = await client.execute(
      'SELECT id, status, end_time, error_message FROM backup_history ORDER BY id'
    );
    const byId = new Map(rows.rows.map((row) => [String(row.id), row]));

    for (const id of ['fresh', 'old']) {
      const row = byId.get(id);
      expect(row?.status).toBe('failed');
      expect(Number(row?.end_time)).toBe(nowSeconds);
      expect(row?.error_message).toBe(INTERRUPTED_RUN_MESSAGE);
    }
    expect(byId.get('done')?.status).toBe('success');
    expect(byId.get('failed')?.status).toBe('failed');
    expect(byId.get('failed')?.end_time).toBeNull();
  });

  test('scheduler runs become pending retries and keep their attempt number', async () => {
    await insertHistoryRow({ id: 'sched', status: 'running', startTime: 1000, retryAttempt: 0 });
    await insertHistoryRow({ id: 'retry', status: 'running', startTime: 1001, retryAttempt: 2 });
    const notified: string[] = [];

    expect(
      await markInterruptedRunningBackups({
        database: db,
        notifyFailure: async (input) => {
          notified.push(input.historyId);
        },
      })
    ).toBe(2);

    // The startup resume retries them or sends the alert.
    expect(notified).toEqual([]);
    const rows = await client.execute(
      `SELECT id, status, retry_state, retry_attempt FROM backup_history
       WHERE id IN ('sched', 'retry') ORDER BY id`
    );
    expect(rows.rows.map((row) => [row.id, row.status, row.retry_state, row.retry_attempt])).toEqual([
      ['retry', 'failed', 'pending', 2],
      ['sched', 'failed', 'pending', 0],
    ]);
  });

  test('is a no-op when nothing is running', async () => {
    const updated = await markInterruptedRunningBackups({ database: db });
    expect(updated).toBe(0);
  });
});
