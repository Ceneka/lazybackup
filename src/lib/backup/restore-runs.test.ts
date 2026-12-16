import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import {
  INTERRUPTED_RESTORE_MESSAGE,
  discardRestoreRun,
  finishRestoreRun,
  getPendingRestoreResult,
  markInterruptedRestoreRuns,
  rememberPendingRestoreResult,
  resetPendingRestoreResultsForTests,
  startRestoreRun,
  withRestoreRun,
  type RestoreRunDb,
} from './restore-runs';
import { LOG_OUTPUT_MAX_CHARS } from './log-cap';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restore-runs-'));
const client = createClient({ url: `file:${path.join(dir, 'data.db')}` });
const testDb = drizzle(client, { schema });
const database = testDb as unknown as RestoreRunDb;

const target = {
  hostKind: 'local' as const,
  serverId: null,
  path: '/srv/app-restore-20261212-1504',
  database: null,
  volume: null,
  retargeted: true,
};

beforeAll(async () => {
  await client.execute(`
    CREATE TABLE restore_runs (
      id text PRIMARY KEY NOT NULL,
      history_id text,
      config_id text NOT NULL,
      source_type text NOT NULL,
      target_summary text,
      start_time integer NOT NULL,
      end_time integer,
      status text NOT NULL,
      error_message text,
      log_output text,
      triggered_by text
    )
  `);
});

beforeEach(async () => {
  await client.execute('DELETE FROM restore_runs');
});

afterAll(async () => {
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function row(id: string) {
  const result = await client.execute({
    sql: 'SELECT * FROM restore_runs WHERE id = ?',
    args: [id],
  });
  return result.rows[0] as Record<string, unknown> | undefined;
}

describe('restore run lifecycle', () => {
  test('starts running and finishes success with a capped log', async () => {
    const id = await startRestoreRun({
      historyId: 'h-1',
      configId: 'cfg-1',
      sourceType: 'path',
      target,
      triggeredBy: 'session',
      database,
      now: new Date('2026-12-12T10:00:00.000Z'),
    });

    const running = await row(id);
    expect(running?.status).toBe('running');
    expect(running?.start_time).toBe(
      Math.floor(new Date('2026-12-12T10:00:00.000Z').getTime() / 1000)
    );
    expect(running?.triggered_by).toBe('session');
    expect(JSON.parse(String(running?.target_summary))).toEqual(target);

    const bigLog = `${'x'.repeat(LOG_OUTPUT_MAX_CHARS)}restore ok`;
    await finishRestoreRun(
      id,
      { status: 'success', logOutput: bigLog },
      { database, now: new Date('2026-12-12T10:01:00.000Z') }
    );

    const done = await row(id);
    expect(done?.status).toBe('success');
    expect(done?.end_time).toBe(
      Math.floor(new Date('2026-12-12T10:01:00.000Z').getTime() / 1000)
    );
    expect(done?.error_message).toBeNull();
    expect(String(done?.log_output)).toStartWith('…[truncated ');
    expect(String(done?.log_output)).toEndWith('restore ok');
  });

  test('finishes failed with the error message', async () => {
    const id = await startRestoreRun({
      historyId: 'h-2',
      configId: 'cfg-1',
      sourceType: 'database',
      target: { ...target, path: null, database: 'app' },
      triggeredBy: 'agent token',
      database,
    });

    await finishRestoreRun(
      id,
      { status: 'failed', errorMessage: 'pg_restore: connection refused' },
      { database }
    );

    const failed = await row(id);
    expect(failed?.status).toBe('failed');
    expect(failed?.error_message).toBe('pg_restore: connection refused');
  });

  test('discard removes a pending placeholder (Bro recall not staged)', async () => {
    const id = await startRestoreRun({
      historyId: 'h-3',
      configId: 'cfg-1',
      sourceType: 'path',
      target,
      database,
    });
    await discardRestoreRun(id, { database });
    expect(await row(id)).toBeUndefined();
  });
});

describe('withRestoreRun', () => {
  test('records success and returns the id', async () => {
    const result = await withRestoreRun(
      {
        historyId: 'h-4',
        configId: 'cfg-2',
        sourceType: 'path',
        target,
        triggeredBy: 'session',
        database,
      },
      async () => ({ log: 'restored 12 files' })
    );

    expect(result.restoreId).not.toBeNull();
    expect(result.result.log).toBe('restored 12 files');
    const stored = await row(result.restoreId as string);
    expect(stored?.status).toBe('success');
    expect(stored?.log_output).toBe('restored 12 files');
  });

  test('records failure and rethrows the original error', async () => {
    await expect(
      withRestoreRun(
        {
          historyId: 'h-5',
          configId: 'cfg-2',
          sourceType: 'docker_volume',
          target: { ...target, path: null, volume: 'data' },
          database,
        },
        async () => {
          throw new Error('docker: no such volume');
        }
      )
    ).rejects.toThrow('docker: no such volume');

    const failed = await client.execute(
      "SELECT * FROM restore_runs WHERE history_id = 'h-5'"
    );
    expect(failed.rows).toHaveLength(1);
    expect(failed.rows[0]?.status).toBe('failed');
    expect(failed.rows[0]?.error_message).toBe('docker: no such volume');
  });

  test('a pending Bro recall leaves no record and rethrows 202 semantics', async () => {
    await expect(
      withRestoreRun(
        {
          historyId: 'h-6',
          configId: 'cfg-2',
          sourceType: 'path',
          target,
          database,
        },
        async () => {
          throw new PeerRecallPendingError('recall-1');
        }
      )
    ).rejects.toBeInstanceOf(PeerRecallPendingError);

    const rows = await client.execute(
      "SELECT id FROM restore_runs WHERE history_id = 'h-6'"
    );
    expect(rows.rows).toHaveLength(0);
  });

  test('a broken recorder never fails the restore', async () => {
    const broken = {
      insert: () => {
        throw new Error('db locked');
      },
      update: () => {
        throw new Error('db locked');
      },
      delete: () => {
        throw new Error('db locked');
      },
    } as unknown as RestoreRunDb;

    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await withRestoreRun(
        {
          historyId: 'h-7',
          configId: 'cfg-2',
          sourceType: 'path',
          target,
          database: broken,
        },
        async () => ({ log: 'still restored' })
      );

      expect(result.restoreId).toBeNull();
      expect(result.result.log).toBe('still restored');
    } finally {
      errors.mockRestore();
    }
  });
});

describe('markInterruptedRestoreRuns', () => {
  test('fails every running row and leaves finished ones alone', async () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    const runningId = await startRestoreRun({
      historyId: 'h-8',
      configId: 'cfg-3',
      sourceType: 'path',
      target,
      database,
      now: new Date('2026-12-12T11:59:00.000Z'),
    });
    const doneId = await startRestoreRun({
      historyId: 'h-9',
      configId: 'cfg-3',
      sourceType: 'path',
      target,
      database,
      now: new Date('2026-12-12T10:00:00.000Z'),
    });
    await finishRestoreRun(doneId, { status: 'success' }, { database });
    const failedId = await startRestoreRun({
      historyId: 'h-10',
      configId: 'cfg-3',
      sourceType: 'path',
      target,
      database,
    });
    await finishRestoreRun(
      failedId,
      { status: 'failed', errorMessage: 'nope' },
      { database }
    );

    const updated = await markInterruptedRestoreRuns({ database, now });
    expect(updated).toBe(1);

    const interrupted = await row(runningId);
    expect(interrupted?.status).toBe('failed');
    expect(interrupted?.error_message).toBe(INTERRUPTED_RESTORE_MESSAGE);
    expect(interrupted?.end_time).toBe(
      Math.floor(now.getTime() / 1000)
    );
    expect((await row(doneId))?.status).toBe('success');
    expect((await row(failedId))?.error_message).toBe('nope');
  });

  test('is a no-op when nothing is running', async () => {
    expect(await markInterruptedRestoreRuns({ database })).toBe(0);
  });
});

describe('pending restore results', () => {
  test('are remembered for an hour and then expire', () => {
    resetPendingRestoreResultsForTests();
    const now = new Date('2026-12-16T10:00:00.000Z');
    rememberPendingRestoreResult(
      'restore-pending',
      {
        id: 'restore-pending',
        historyId: 'h-1',
        configId: 'cfg-1',
        sourceType: 'path',
        target,
        startTime: now,
        endTime: now,
        status: 'waiting',
        errorMessage: null,
        triggeredBy: 'session',
        recallId: 'recall-1',
        message: 'Waiting',
      },
      { now }
    );
    expect(
      getPendingRestoreResult('restore-pending', {
        now: new Date(now.getTime() + 30 * 60 * 1000),
      })?.recallId
    ).toBe('recall-1');
    expect(
      getPendingRestoreResult('restore-pending', {
        now: new Date(now.getTime() + 61 * 60 * 1000),
      })
    ).toBeNull();
    resetPendingRestoreResultsForTests();
  });
});
