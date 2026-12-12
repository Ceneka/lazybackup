import { backupHistory } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

/**
 * No backup run survives a process restart: the execution loop lives in this
 * process. At boot every `running` row is therefore interrupted, even a fresh
 * one; leaving it `running` blocks the config with 409 on Run until the 6 h
 * stale cutoff.
 */
export const INTERRUPTED_RUN_MESSAGE =
  'Interrupted: LazyBackup restarted while this run was in progress.';

type RuntimeDb = (typeof import('@/lib/db'))['db'];

/**
 * Mark every `running` history row failed. Returns how many rows were updated.
 * `database` is a test seam; production uses the shared client (imported
 * lazily so importing this module never opens the real database).
 */
export async function markInterruptedRunningBackups(
  options: { database?: RuntimeDb; now?: Date } = {}
): Promise<number> {
  const database = options.database ?? (await import('@/lib/db')).db;
  const now = options.now ?? new Date();

  const updated = await database
    .update(backupHistory)
    .set({
      status: 'failed',
      endTime: now,
      errorMessage: INTERRUPTED_RUN_MESSAGE,
    })
    .where(eq(backupHistory.status, 'running'))
    .returning({ id: backupHistory.id });

  return updated.length;
}
