import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';
import { subscribeBackupEvents } from '@/lib/events/backup-events';
import {
  getLiveLogSnapshot,
  resetLiveLogForTests,
} from '@/lib/events/run-live-log';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import {
  PENDING_RESTORE_RESULT_MAX_ENTRIES,
  INTERRUPTED_RESTORE_MESSAGE,
  discardRestoreRun,
  finishRestoreRun,
  getPendingRestoreResult,
  markInterruptedRestoreRuns,
  pendingRestoreResultCountForTests,
  rememberPendingRestoreResult,
  resetPendingRestoreResultsForTests,
  startRestoreJob,
  startRestoreRun,
  withRestoreRun,
  type PendingRestoreResult,
  type RestoreRunDb,
} from './restore-runs';
import {
  activeRestoreCount,
  cancelRestore,
  isRestoreActive,
  resetRestoreControlForTests,
} from './restore-control';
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

function pendingResult(id: string, now: Date): PendingRestoreResult {
  return {
    id,
    historyId: 'h-1',
    configId: 'cfg-1',
    sourceType: 'path',
    target,
    startTime: now,
    endTime: now,
    status: 'waiting',
    errorMessage: null,
    triggeredBy: 'session',
    recallId: `recall-${id}`,
    message: 'Waiting',
  };
}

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
        },
        { notifyFailure: () => {} }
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
  test('removes only the temp folders a killed restore left next to its target', async () => {
    const parent = await fs.mkdtemp(path.join(dir, 'restore-parent-'));
    const restoreTarget = path.join(parent, 'site');
    const orphan = path.join(parent, '.site.lazybackup-restore-Ab12Cd');
    const kept = [
      '.other.lazybackup-restore-Ab12Cd',
      '.site.lazybackup-restore-notours',
      'site-data',
    ];
    await fs.mkdir(path.join(orphan, 'half'), { recursive: true });
    for (const name of kept) await fs.mkdir(path.join(parent, name));
    await fs.symlink(path.join(parent, 'site-data'), path.join(parent, '.site.lazybackup-restore-Zz99Zz'));
    await startRestoreRun({
      historyId: 'h-temps',
      configId: 'cfg-3',
      sourceType: 'path',
      target: { ...target, path: restoreTarget },
      database,
    });

    await markInterruptedRestoreRuns({ database, notifyFailure: async () => true });

    expect((await fs.readdir(parent)).sort()).toEqual(
      [...kept, '.site.lazybackup-restore-Zz99Zz'].sort()
    );
  });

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

    const updated = await markInterruptedRestoreRuns({
      database,
      now,
      notifyFailure: () => {},
    });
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
    expect(
      await markInterruptedRestoreRuns({ database, notifyFailure: () => {} })
    ).toBe(0);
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

  test('purges expired entries when remembering a new result', () => {
    resetPendingRestoreResultsForTests();
    const now = new Date('2026-12-16T10:00:00.000Z');
    rememberPendingRestoreResult('expired-1', pendingResult('expired-1', now), {
      now,
      ttlMs: 1000,
    });
    rememberPendingRestoreResult('expired-2', pendingResult('expired-2', now), {
      now,
      ttlMs: 1000,
    });
    expect(pendingRestoreResultCountForTests()).toBe(2);

    const later = new Date(now.getTime() + 2000);
    rememberPendingRestoreResult('fresh', pendingResult('fresh', later), {
      now: later,
      ttlMs: 60_000,
    });
    expect(pendingRestoreResultCountForTests()).toBe(1);
    expect(getPendingRestoreResult('fresh', { now: later })).not.toBeNull();
    expect(
      getPendingRestoreResult('expired-1', { now: later })
    ).toBeNull();
    resetPendingRestoreResultsForTests();
  });

  test('caps the cache and evicts the oldest entries', () => {
    resetPendingRestoreResultsForTests();
    const now = new Date('2026-12-16T10:00:00.000Z');
    const total = PENDING_RESTORE_RESULT_MAX_ENTRIES + 5;
    for (let i = 0; i < total; i += 1) {
      const id = `pending-${i}`;
      rememberPendingRestoreResult(id, pendingResult(id, now), { now });
    }
    expect(pendingRestoreResultCountForTests()).toBe(
      PENDING_RESTORE_RESULT_MAX_ENTRIES
    );
    expect(getPendingRestoreResult('pending-0', { now })).toBeNull();
    expect(getPendingRestoreResult('pending-4', { now })).toBeNull();
    expect(getPendingRestoreResult('pending-5', { now })).not.toBeNull();
    expect(
      getPendingRestoreResult(`pending-${total - 1}`, { now })
    ).not.toBeNull();
    resetPendingRestoreResultsForTests();
  });

  test('synchronous jobs can skip remembering a pending recall result', async () => {
    resetPendingRestoreResultsForTests();
    const job = await startRestoreJob(
      {
        historyId: 'h-sync-pending',
        configId: 'cfg-2',
        sourceType: 'path',
        target,
        database,
      },
      async () => {
        throw new PeerRecallPendingError('recall-sync');
      },
      { rememberPending: false }
    );
    await expect(job.done).rejects.toBeInstanceOf(PeerRecallPendingError);
    expect(job.restoreId).not.toBeNull();
    expect(getPendingRestoreResult(job.restoreId as string)).toBeNull();
    expect(pendingRestoreResultCountForTests()).toBe(0);
    expect(await row(job.restoreId as string)).toBeUndefined();
  });
});

describe('restore job lifecycle cleanup', () => {
  test('a cancelled job that surfaces a pending recall fails as cancelled, not waiting', async () => {
    resetPendingRestoreResultsForTests();
    resetRestoreControlForTests();
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const job = await startRestoreJob(
      {
        historyId: 'h-cancel',
        configId: 'cfg-2',
        sourceType: 'path',
        target,
        database,
        triggeredBy: 'session',
      },
      async ({ signal }) => {
        markStarted?.();
        await new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new PeerRecallPendingError('recall-cancelled'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(new PeerRecallPendingError('recall-cancelled')),
            { once: true }
          );
        });
        throw new Error('unreachable');
      }
    );
    await started;
    expect(job.restoreId).not.toBeNull();
    expect(cancelRestore(job.restoreId as string)).toBe(true);
    await expect(job.done).rejects.toThrow('Cancelled by user');

    const stored = await row(job.restoreId as string);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('Cancelled by user');
    expect(getPendingRestoreResult(job.restoreId as string)).toBeNull();
    expect(isRestoreActive(job.restoreId as string)).toBe(false);
    expect(activeRestoreCount()).toBe(0);
    expect(getLiveLogSnapshot('restore', job.restoreId as string)).toBeNull();
    resetRestoreControlForTests();
  });

  test('a failing runner records failed and releases live log, control and onFinally', async () => {
    resetLiveLogForTests();
    resetRestoreControlForTests();
    let onFinallyCalls = 0;
    const job = await startRestoreJob(
      {
        historyId: 'h-fail',
        configId: 'cfg-2',
        sourceType: 'path',
        target,
        database,
      },
      async ({ restoreId, onLog, onPhase }) => {
        expect(restoreId).not.toBeNull();
        onPhase('restoring');
        onLog('Restoring path…\n');
        throw new Error('disk full');
      },
      {
        onFinally: () => {
          onFinallyCalls += 1;
        },
        notifyFailure: () => {},
      }
    );
    await expect(job.done).rejects.toThrow('disk full');
    const id = job.restoreId as string;
    const stored = await row(id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('disk full');
    expect(String(stored?.log_output)).toContain('Restoring path');
    expect(isRestoreActive(id)).toBe(false);
    expect(activeRestoreCount()).toBe(0);
    expect(getLiveLogSnapshot('restore', id)).toBeNull();
    expect(onFinallyCalls).toBe(1);
    resetLiveLogForTests();
    resetRestoreControlForTests();
  });

  test('a throwing event listener never breaks a restore job or leaks its row', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    const unsub = subscribeBackupEvents((event) => {
      if (event.type === 'restore.started' || event.type === 'restore.finished') {
        throw new Error('sse listener blew up');
      }
    });
    resetRestoreControlForTests();
    let onFinallyCalls = 0;
    try {
      const job = await startRestoreJob(
        {
          historyId: 'h-listener',
          configId: 'cfg-2',
          sourceType: 'path',
          target,
          database,
        },
        async ({ onLog }) => {
          onLog('restored\n');
          return { log: 'restored' };
        },
        {
          onFinally: () => {
            onFinallyCalls += 1;
          },
        }
      );
      await expect(job.done).resolves.toEqual({ log: 'restored' });
      const id = job.restoreId as string;
      expect((await row(id))?.status).toBe('success');
      expect(isRestoreActive(id)).toBe(false);
      expect(activeRestoreCount()).toBe(0);
      expect(getLiveLogSnapshot('restore', id)).toBeNull();
      expect(onFinallyCalls).toBe(1);
      expect(errors).toHaveBeenCalled();
    } finally {
      unsub();
      errors.mockRestore();
      resetRestoreControlForTests();
      resetLiveLogForTests();
    }
  });
});


describe('restore.failed webhook notifications', () => {
  const notices: unknown[] = [];

  beforeEach(() => {
    notices.length = 0;
  });

  test('sends once on failure with restoreId and target', async () => {
    const job = await startRestoreJob(
      {
        historyId: 'h-notify-fail',
        configId: 'cfg-notify',
        sourceType: 'path',
        target,
        database,
      },
      async () => {
        throw new Error('restore broke');
      },
      {
        notifyFailure: (notice) => {
          notices.push(notice);
        },
      }
    );
    await expect(job.done).rejects.toThrow('restore broke');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      restoreId: job.restoreId,
      historyId: 'h-notify-fail',
      configId: 'cfg-notify',
      errorMessage: 'restore broke',
      target,
    });
  });

  test('does not send on success, user cancel, or pending Bro recall', async () => {
    const success = await startRestoreJob(
      {
        historyId: 'h-notify-ok',
        configId: 'cfg-notify',
        sourceType: 'path',
        target,
        database,
      },
      async () => ({ log: 'ok' }),
      { notifyFailure: (notice) => notices.push(notice) }
    );
    await expect(success.done).resolves.toEqual({ log: 'ok' });

    let readyToCancel: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      readyToCancel = resolve;
    });
    const cancelled = await startRestoreJob(
      {
        historyId: 'h-notify-cancel',
        configId: 'cfg-notify',
        sourceType: 'path',
        target,
        database,
      },
      async ({ signal }) => {
        readyToCancel?.();
        await new Promise<never>((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
      { notifyFailure: (notice) => notices.push(notice) }
    );
    await started;
    expect(cancelRestore(cancelled.restoreId as string)).toBe(true);
    await expect(cancelled.done).rejects.toThrow('Cancelled by user');

    const pending = await startRestoreJob(
      {
        historyId: 'h-notify-pending',
        configId: 'cfg-notify',
        sourceType: 'path',
        target,
        database,
      },
      async () => {
        throw new PeerRecallPendingError('recall-wait');
      },
      {
        rememberPending: false,
        notifyFailure: (notice) => notices.push(notice),
      }
    );
    await expect(pending.done).rejects.toBeInstanceOf(PeerRecallPendingError);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices).toHaveLength(0);
  });

  test('interrupted restores at startup notify once without duplicates', async () => {
    const interrupted = await startRestoreRun({
      historyId: 'h-interrupted-notice',
      configId: 'cfg-notify',
      sourceType: 'path',
      target,
      database,
      now: new Date('2026-12-12T11:59:00.000Z'),
    });
    const now = new Date('2026-12-12T12:00:00.000Z');
    const notifyFailure = (notice: unknown) => {
      notices.push(notice);
    };
    expect(
      await markInterruptedRestoreRuns({
        database,
        now,
        notifyFailure,
      })
    ).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      restoreId: interrupted,
      historyId: 'h-interrupted-notice',
      configId: 'cfg-notify',
      errorMessage: INTERRUPTED_RESTORE_MESSAGE,
      target,
    });
    // Second startup sees no running rows: no duplicate notification.
    expect(
      await markInterruptedRestoreRuns({
        database,
        now,
        notifyFailure,
      })
    ).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notices).toHaveLength(1);
  });
});
