/**
 * Restore records (`restore_runs`).
 *
 * A restore is synchronous (the HTTP request runs it), so the row is written
 * `running` right before the pipeline starts and finished in a `finally`-style
 * path by {@link withRestoreRun}. Recording must never break a restore: a
 * failed insert/update is logged and the restore continues.
 */

import { db as appDb } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import { eq } from 'drizzle-orm';
import { capLogOutput } from './log-cap';
import type { RestoreTargetSummary } from './restore-target-summary';

export const INTERRUPTED_RESTORE_MESSAGE =
  'Interrupted: LazyBackup restarted while this restore was in progress.';

export const RESTORE_TRIGGER_SESSION = 'session';
export const RESTORE_TRIGGER_MCP = 'mcp';

/** Columns/tables the lifecycle needs; a test seam like `markInterruptedRunningBackups`. */
export type RestoreRunDb = Pick<typeof appDb, 'insert' | 'update' | 'delete'>;

/** `session`, `mcp`, or the API token name that asked for the restore. */
export function restoreTriggeredBy(auth: {
  via?: string | null;
  apiToken?: { name?: string | null } | null;
}): string {
  if (auth.via === 'bearer') {
    return auth.apiToken?.name?.trim() || 'api token';
  }
  return RESTORE_TRIGGER_SESSION;
}

export type StartRestoreRunInput = {
  historyId: string;
  configId: string;
  sourceType: string;
  target: RestoreTargetSummary;
  triggeredBy?: string | null;
  now?: Date;
  database?: RestoreRunDb;
};

/** Insert the `running` row and return its id. */
export async function startRestoreRun(
  input: StartRestoreRunInput
): Promise<string> {
  const database = input.database ?? (await import('@/lib/db')).db;
  const id = crypto.randomUUID();
  await database.insert(restoreRuns).values({
    id,
    historyId: input.historyId,
    configId: input.configId,
    sourceType: input.sourceType,
    targetSummary: JSON.stringify(input.target),
    startTime: input.now ?? new Date(),
    status: 'running',
    triggeredBy: input.triggeredBy ?? null,
  });
  return id;
}

/** Finish a restore row. Error text/log are capped like backup history. */
export async function finishRestoreRun(
  id: string,
  outcome: {
    status: 'success' | 'failed';
    errorMessage?: string | null;
    logOutput?: string | null;
  },
  options: { database?: RestoreRunDb; now?: Date } = {}
): Promise<void> {
  const database = options.database ?? (await import('@/lib/db')).db;
  const errorMessage =
    outcome.status === 'failed'
      ? (outcome.errorMessage ?? 'Restore failed').slice(0, 4000)
      : null;
  await database
    .update(restoreRuns)
    .set({
      status: outcome.status,
      endTime: options.now ?? new Date(),
      errorMessage,
      logOutput: capLogOutput(outcome.logOutput) ?? null,
    })
    .where(eq(restoreRuns.id, id));
}

/**
 * Drop a still-`running` row when nothing happened yet (a Bro mailbox recall
 * was not staged: the request returns 202 and the client retries later).
 */
export async function discardRestoreRun(
  id: string,
  options: { database?: RestoreRunDb } = {}
): Promise<void> {
  const database = options.database ?? (await import('@/lib/db')).db;
  await database.delete(restoreRuns).where(eq(restoreRuns.id, id));
}

async function recordQuietly(action: () => Promise<void>, what: string) {
  try {
    await action();
  } catch (error) {
    // Observability must never turn a working restore into a failure.
    console.error(`Could not record restore ${what}:`, error);
  }
}

/**
 * Run a restore pipeline under a `restore_runs` row.
 *
 * - success → row `success` with the pipeline log
 * - failure → row `failed` with the error message, then the error rethrows
 * - Bro recall still pending (HTTP 202) → the placeholder row is removed; the
 *   restore has not moved any data yet, and the client polls again.
 */
export async function withRestoreRun<T extends { log?: string | null }>(
  input: StartRestoreRunInput,
  operation: () => Promise<T>
): Promise<{ restoreId: string | null; result: T }> {
  const database = input.database;
  let restoreId: string | null = null;
  await recordQuietly(async () => {
    restoreId = await startRestoreRun(input);
  }, 'start');

  try {
    const result = await operation();
    if (restoreId) {
      const id = restoreId;
      await recordQuietly(
        () =>
          finishRestoreRun(
            id,
            { status: 'success', logOutput: result?.log ?? null },
            { database }
          ),
        'success'
      );
    }
    return { restoreId, result };
  } catch (error) {
    if (error instanceof PeerRecallPendingError) {
      if (restoreId) {
        const id = restoreId;
        await recordQuietly(
          () => discardRestoreRun(id, { database }),
          'pending recall'
        );
      }
      throw error;
    }
    if (restoreId) {
      const id = restoreId;
      await recordQuietly(
        () =>
          finishRestoreRun(
            id,
            {
              status: 'failed',
              errorMessage: error instanceof Error ? error.message : String(error),
            },
            { database }
          ),
        'failure'
      );
    }
    throw error;
  }
}

/**
 * No restore survives a process restart (the pipeline runs in this process).
 * At boot every `running` row is therefore failed, like interrupted backups.
 */
export async function markInterruptedRestoreRuns(
  options: { database?: RestoreRunDb; now?: Date } = {}
): Promise<number> {
  const database = options.database ?? (await import('@/lib/db')).db;
  const now = options.now ?? new Date();

  const updated = await database
    .update(restoreRuns)
    .set({
      status: 'failed',
      endTime: now,
      errorMessage: INTERRUPTED_RESTORE_MESSAGE,
    })
    .where(eq(restoreRuns.status, 'running'))
    .returning({ id: restoreRuns.id });

  return updated.length;
}
