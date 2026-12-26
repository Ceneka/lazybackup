import { backupHistory } from '@/lib/db/schema';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { FailureNotifier } from './retry-state';

/**
 * No backup run survives a process restart: the execution loop lives in this
 * process. At boot every `running` row is therefore interrupted, even a fresh
 * one; leaving it `running` blocks the config with 409 on Run until the 6 h
 * stale cutoff.
 */
export const INTERRUPTED_RUN_MESSAGE =
  'Interrupted: LazyBackup restarted while this run was in progress.';

type RuntimeDb = (typeof import('@/lib/db'))['db'];

const defaultNotify: FailureNotifier = async (input) => {
  const { notifyBackupFailure } = await import('@/lib/notify/failure-webhook');
  await notifyBackupFailure(input);
};

/**
 * Mark every `running` history row failed. Returns how many rows were updated.
 *
 * Nobody saw these runs fail, so each one has to surface:
 * - a run started by the scheduler (`retry_attempt` set) becomes `pending`, and
 *   the startup resume retries it or sends the alert. Its attempt number stays,
 *   so a backup that itself kills the process stops at the configured limit;
 * - any other run sends the failure webhook now, in the background.
 *
 * `database`/`notifyFailure` are test seams; production uses the shared client
 * (imported lazily so importing this module never opens the real database).
 */
export async function markInterruptedRunningBackups(
  options: {
    database?: RuntimeDb;
    now?: Date;
    notifyFailure?: FailureNotifier;
  } = {}
): Promise<number> {
  const database = options.database ?? (await import('@/lib/db')).db;
  const now = options.now ?? new Date();
  const failed = {
    status: 'failed' as const,
    endTime: now,
    errorMessage: INTERRUPTED_RUN_MESSAGE,
  };

  const scheduled = await database
    .update(backupHistory)
    .set({ ...failed, retryState: 'pending', retryAt: null })
    .where(
      and(eq(backupHistory.status, 'running'), isNotNull(backupHistory.retryAttempt))
    )
    .returning({ id: backupHistory.id });

  const others = await database
    .update(backupHistory)
    .set(failed)
    .where(
      and(eq(backupHistory.status, 'running'), isNull(backupHistory.retryAttempt))
    )
    .returning({ id: backupHistory.id, configId: backupHistory.configId });

  const notifyFailure = options.notifyFailure ?? defaultNotify;
  for (const row of others) {
    void Promise.resolve(
      notifyFailure({
        historyId: row.id,
        configId: row.configId,
        errorMessage: INTERRUPTED_RUN_MESSAGE,
      })
    ).catch((error) => {
      console.error('Failure webhook notify error:', error);
    });
  }

  return scheduled.length + others.length;
}
