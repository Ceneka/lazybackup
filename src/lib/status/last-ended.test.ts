import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { lastEndedRunsQuery, type StatusDatabase } from './last-ended';

type Row = {
  id: string;
  configId: string;
  status: 'running' | 'success' | 'failed';
  startTime: number;
  endTime: number | null;
};

const ROWS: Row[] = [
  // cfg-1: the newest row is still running; the last finished run wins.
  { id: 'a1', configId: 'cfg-1', status: 'success', startTime: 1_000, endTime: 1_100 },
  { id: 'a2', configId: 'cfg-1', status: 'failed', startTime: 2_000, endTime: 2_200 },
  { id: 'a3', configId: 'cfg-1', status: 'running', startTime: 3_000, endTime: null },
  // cfg-2: a single finished run.
  { id: 'b1', configId: 'cfg-2', status: 'success', startTime: 500, endTime: 700 },
  // cfg-3: never finished (running only) — must not appear.
  { id: 'c1', configId: 'cfg-3', status: 'running', startTime: 900, endTime: null },
  // A config that is not requested is ignored.
  { id: 'd1', configId: 'cfg-4', status: 'success', startTime: 900, endTime: 950 },
];

/** The pre-optimisation algorithm: scan every row, first by end_time desc. */
function referenceLastEnded(configIds: readonly string[]): Map<string, number> {
  const wanted = new Set(configIds);
  const sorted = [...ROWS].sort((left, right) => (right.endTime ?? -1) - (left.endTime ?? -1));
  const result = new Map<string, number>();
  for (const row of sorted) {
    if (!wanted.has(row.configId)) continue;
    if (result.has(row.configId)) continue;
    if (row.status === 'running' || row.endTime == null) continue;
    result.set(row.configId, row.endTime);
  }
  return result;
}

let dir: string;
let client: Client;
let database: StatusDatabase;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-status-last-ended-'));
  client = createClient({ url: `file:${path.join(dir, 'data.db')}` });
  await client.executeMultiple(`
    CREATE TABLE backup_history (
      id TEXT PRIMARY KEY NOT NULL,
      config_id TEXT NOT NULL,
      start_time INTEGER NOT NULL,
      end_time INTEGER,
      status TEXT NOT NULL
    );
  `);
  database = drizzle(client, { schema }) as StatusDatabase;
  for (const row of ROWS) {
    await client.execute({
      sql: 'INSERT INTO backup_history (id, config_id, start_time, end_time, status) VALUES (?, ?, ?, ?, ?)',
      args: [row.id, row.configId, row.startTime, row.endTime, row.status],
    });
  }
});

afterAll(async () => {
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('lastEndedRunsQuery', () => {
  test('matches the old full-scan algorithm for enabled configs', async () => {
    const configIds = ['cfg-1', 'cfg-2', 'cfg-3'];
    const rows = await lastEndedRunsQuery(database, configIds);
    const actual = new Map(
      rows
        .filter((row) => row.endTime != null)
        .map((row) => [
          row.configId,
          Math.floor(new Date(row.endTime as Date).getTime() / 1000),
        ])
    );
    expect(actual).toEqual(referenceLastEnded(configIds));
  });

  test('returns one row per requested config and ignores others', async () => {
    const rows = await lastEndedRunsQuery(database, ['cfg-1', 'cfg-2']);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.configId).sort()).toEqual(['cfg-1', 'cfg-2']);
  });

  test('running rows never shadow the last finished run', async () => {
    const rows = await lastEndedRunsQuery(database, ['cfg-1', 'cfg-3']);
    expect(rows).toHaveLength(1);
    expect(rows[0].configId).toBe('cfg-1');
    expect(new Date(rows[0].endTime as Date).getTime()).toBe(2_200_000);
  });
});
