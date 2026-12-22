/**
 * Restore records (`restore_runs`) and restore jobs.
 *
 * A restore is now an asynchronous job: the route/MCP validates, creates a
 * `running` row, registers an AbortController and lets the pipeline run in this
 * process. The row is finished in a `finally`-style path by `startRestoreJob`
 * (success/failed) or dropped when a Bro recall is still pending. Recording
 * must never break a restore: a failed insert/update is logged and the restore
 * continues.
 */

import { db as appDb } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { emitRestoreEvent } from '@/lib/events/backup-events';
import {
  appendLiveLog,
  beginLiveRun,
  finishLiveRun,
  setLivePhase,
} from '@/lib/events/run-live-log';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import { eq } from 'drizzle-orm';
import { capLogOutput, LOG_OUTPUT_MAX_CHARS } from './log-cap';
import {
  parseRestoreTargetSummary,
  type RestoreTargetSummary,
} from './restore-target-summary';
import type { RestoreFailureNotice } from '@/lib/notify/failure-webhook';
import { RUN_CANCELLED_BY_USER_MESSAGE, cancellationErrorFromSignal } from './run-control';
import { acquireRestoreControl } from './restore-control';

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

export type PendingRestoreResult = {
  id: string;
  historyId: string | null;
  configId: string;
  sourceType: string;
  target: RestoreTargetSummary;
  startTime: Date;
  endTime: Date | null;
  status: 'waiting';
  errorMessage: null;
  triggeredBy: string | null;
  recallId: string;
  message: string;
};

export const PENDING_RESTORE_RESULT_TTL_MS = 60 * 60 * 1000;

/** Hard cap for the in-memory pending recall cache (oldest entries evicted). */
export const PENDING_RESTORE_RESULT_MAX_ENTRIES = 500;

type PendingEntry = { result: PendingRestoreResult; expiresAt: number };

type PendingGlobal = typeof globalThis & {
  __lazybackupPendingRestoreResults?: Map<string, PendingEntry>;
};

function pendingStore(): Map<string, PendingEntry> {
  const g = globalThis as PendingGlobal;
  if (!g.__lazybackupPendingRestoreResults) {
    g.__lazybackupPendingRestoreResults = new Map();
  }
  return g.__lazybackupPendingRestoreResults;
}

/**
 * Remember the "waiting for Bro recall" outcome after its placeholder row was
 * dropped, so GET /api/restores/:id can report it for a while.
 */
export function rememberPendingRestoreResult(
  restoreId: string,
  result: PendingRestoreResult,
  options: { now?: Date; ttlMs?: number } = {}
): void {
  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? PENDING_RESTORE_RESULT_TTL_MS;
  const nowMs = now.getTime();
  const store = pendingStore();
  for (const [id, entry] of store) {
    if (entry.expiresAt <= nowMs) store.delete(id);
  }
  // Re-insert so refreshing an existing id moves it to the newest slot.
  store.delete(restoreId);
  store.set(restoreId, {
    result,
    expiresAt: nowMs + ttlMs,
  });
  while (store.size > PENDING_RESTORE_RESULT_MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function getPendingRestoreResult(
  restoreId: string,
  options: { now?: Date } = {}
): PendingRestoreResult | null {
  const entry = pendingStore().get(restoreId);
  if (!entry) return null;
  const now = options.now ?? new Date();
  if (entry.expiresAt <= now.getTime()) {
    pendingStore().delete(restoreId);
    return null;
  }
  return entry.result;
}

export function resetPendingRestoreResultsForTests(): void {
  pendingStore().clear();
}

/** Test helper: current number of remembered pending restore results. */
export function pendingRestoreResultCountForTests(): number {
  return pendingStore().size;
}

export type RestoreFailureNotifier = (
  notice: RestoreFailureNotice
) => void | Promise<unknown>;

/**
 * Fire-and-forget `restore.failed` webhook. Dynamic import keeps startup and
 * restore flows from loading the webhook/pinned-fetch graph eagerly; a broken
 * webhook can never change the restore result.
 */
function fireRestoreFailureNotification(
  notice: RestoreFailureNotice,
  notifier?: RestoreFailureNotifier
): void {
  const task = notifier
    ? Promise.resolve().then(() => notifier(notice))
    : import('@/lib/notify/failure-webhook').then(({ notifyRestoreFailure }) =>
        notifyRestoreFailure(notice)
      );
  void task.catch((error) => {
    console.error('Restore failure webhook notify error:', error);
  });
}

export type RestoreRunnerContext = {
  restoreId: string | null;
  signal: AbortSignal;
  /** Append a line/text to the live restore log (also kept for the failure log). */
  onLog: (text: string) => void;
  /** Update the current live phase shown by the UI. */
  onPhase: (phase: string) => void;
};

export type RestoreJobHandle<T> = {
  restoreId: string | null;
  done: Promise<T>;
};

function appendCollected(current: string, text: string): string {
  if (!text) return current;
  const next = current + text;
  if (next.length <= LOG_OUTPUT_MAX_CHARS) return next;
  return next.slice(-LOG_OUTPUT_MAX_CHARS);
}

/**
 * Start a restore pipeline as an in-process job.
 *
 * Inserts the `running` row, registers the abort controller, emits
 * `restore.started`, and runs `runner` in the background. The returned `done`
 * promise resolves with the runner result or rejects with its error (including
 * `PeerRecallPendingError`); it already has a no-op rejection handler attached
 * so async callers cannot trigger an unhandled rejection.
 */
export async function startRestoreJob<T extends { log?: string | null }>(
  input: StartRestoreRunInput,
  runner: (context: RestoreRunnerContext) => Promise<T>,
  options: {
    onFinally?: () => void | Promise<void>;
    /**
     * Remember a pending Bro recall result in memory so `GET /restores/:id`
     * can report it after the row was dropped. Synchronous callers (wait)
     * never expose the restoreId to poll, so they can skip it.
     */
    rememberPending?: boolean;
    /** Test/system seam for the fire-and-forget restore.failed webhook. */
    notifyFailure?: RestoreFailureNotifier;
  } = {}
): Promise<RestoreJobHandle<T>> {
  const database = input.database;
  const rememberPending = options.rememberPending !== false;
  let restoreId: string | null = null;
  await recordQuietly(async () => {
    restoreId = await startRestoreRun(input);
  }, 'start');
  const id = restoreId;

  const control = id
    ? acquireRestoreControl(id)
    : {
        signal: new AbortController().signal,
        owned: true,
        finish: () => {},
      };

  let collected = '';
  const onLog = (text: string) => {
    if (!text) return;
    collected = appendCollected(collected, text);
    if (id) appendLiveLog('restore', id, text, input.configId);
  };
  const onPhase = (phase: string) => {
    if (id) setLivePhase('restore', id, phase, input.configId);
  };

  const done = (async (): Promise<T> => {
    try {
      // Setup runs inside try/catch/finally so a failing listener or hook
      // still fails the row, clears the live buffer, releases the controller
      // and calls `onFinally`.
      if (id) {
        beginLiveRun('restore', id, input.configId);
        emitRestoreEvent({
          type: 'restore.started',
          restoreId: id,
          historyId: input.historyId,
          configId: input.configId,
          status: 'running',
          at: new Date().toISOString(),
        });
        setLivePhase('restore', id, 'starting', input.configId);
      }

      const result = await runner({
        restoreId: id,
        signal: control.signal,
        onLog,
        onPhase,
      });
      if (id && result?.log && !collected.includes(result.log)) {
        onLog(result.log);
      }
      if (id) finishLiveRun('restore', id);
      if (id) {
        await recordQuietly(
          () =>
            finishRestoreRun(
              id,
              {
                status: 'success',
                logOutput: result?.log ?? (collected || null),
              },
              { database }
            ),
          'success'
        );
        emitRestoreEvent({
          type: 'restore.finished',
          restoreId: id,
          historyId: input.historyId,
          configId: input.configId,
          status: 'success',
          at: new Date().toISOString(),
        });
      }
      return result;
    } catch (error) {
      const cancellation = cancellationErrorFromSignal(control.signal);
      // A cancelled job is a failure even if it surfaced as a pending recall
      // (the user stopped it before the next recall wait).
      if (!cancellation && error instanceof PeerRecallPendingError) {
        if (id) {
          await recordQuietly(
            () => discardRestoreRun(id, { database }),
            'pending recall'
          );
          if (rememberPending) {
            rememberPendingRestoreResult(id, {
              id,
              historyId: input.historyId,
              configId: input.configId,
              sourceType: input.sourceType,
              target: input.target,
              startTime: input.now ?? new Date(),
              endTime: new Date(),
              status: 'waiting',
              errorMessage: null,
              triggeredBy: input.triggeredBy ?? null,
              recallId: error.recallId,
              message: error.message,
            });
          }
          finishLiveRun('restore', id);
          emitRestoreEvent({
            type: 'restore.finished',
            restoreId: id,
            historyId: input.historyId,
            configId: input.configId,
            status: 'waiting',
            errorMessage: error.message,
            recallId: error.recallId,
            at: new Date().toISOString(),
          });
        }
        throw error;
      }

      const failureMessage =
        cancellation?.message ??
        (error instanceof Error ? error.message : String(error));
      if (cancellation) {
        onLog(
          `\n${RUN_CANCELLED_BY_USER_MESSAGE}. The restore was interrupted; the restore target may be partially modified.`
        );
      }
      if (id) finishLiveRun('restore', id);
      if (id) {
        await recordQuietly(
          () =>
            finishRestoreRun(
              id,
              {
                status: 'failed',
                errorMessage: failureMessage,
                logOutput: collected || null,
              },
              { database }
            ),
          'failure'
        );
        emitRestoreEvent({
          type: 'restore.finished',
          restoreId: id,
          historyId: input.historyId,
          configId: input.configId,
          status: 'failed',
          errorMessage: failureMessage,
          at: new Date().toISOString(),
        });
      }
      // User cancels are deliberate and never page anyone. Everything else is a
      // failed restore attempt and sends `restore.failed` (fire-and-forget).
      if (!cancellation) {
        fireRestoreFailureNotification(
          {
            restoreId: id,
            historyId: input.historyId,
            configId: input.configId,
            errorMessage: failureMessage,
            target: input.target,
            endedAt: new Date(),
          },
          options.notifyFailure
        );
      }
      throw cancellation ?? error;
    } finally {
      if (id) finishLiveRun('restore', id);
      control.finish();
      if (options.onFinally) {
        try {
          await options.onFinally();
        } catch (error) {
          console.error('Restore job cleanup failed:', error);
        }
      }
    }
  })();
  // Async callers may never await `done`; keep its failure from surfacing as
  // an unhandled rejection. Wait callers still receive the rejection via await.
  void done.catch(() => {});
  return { restoreId: id, done };
}

/**
 * Run a restore pipeline under a `restore_runs` row (synchronous wrapper kept
 * for callers/tests that need to await the result).
 */
export async function withRestoreRun<T extends { log?: string | null }>(
  input: StartRestoreRunInput,
  operation: () => Promise<T>,
  options: { notifyFailure?: RestoreFailureNotifier } = {}
): Promise<{ restoreId: string | null; result: T }> {
  const job = await startRestoreJob(input, () => operation(), {
    rememberPending: false,
    notifyFailure: options.notifyFailure,
  });
  const result = await job.done;
  return { restoreId: job.restoreId, result };
}

/**
 * A streamed restore extracts next to its target and renames at the end. A
 * killed process never reaches its cleanup, so drop those temp entries at
 * startup, when no restore of this instance can be using them. Never throws.
 */
async function removeInterruptedRestoreTemps(target: string): Promise<void> {
  try {
    const { removeLocalRestoreTemps } = await import('./path-stream-restore');
    const removed = await removeLocalRestoreTemps(target);
    if (removed > 0) {
      console.log(`Removed ${removed} temporary folder(s) of an interrupted restore`);
    }
  } catch (error) {
    console.warn('Could not remove temporary folders of an interrupted restore:', error);
  }
}

/**
 * No restore survives a process restart (the pipeline runs in this process).
 * At boot every `running` row is therefore failed, like interrupted backups.
 */
export async function markInterruptedRestoreRuns(
  options: {
    database?: RestoreRunDb;
    now?: Date;
    /** Test seam for the fire-and-forget restore.failed webhook. */
    notifyFailure?: RestoreFailureNotifier;
  } = {}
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
    .returning({
      id: restoreRuns.id,
      historyId: restoreRuns.historyId,
      configId: restoreRuns.configId,
      targetSummary: restoreRuns.targetSummary,
    });

  // Each row transitions running → failed exactly once, so a restart never
  // duplicates this alert. Fire-and-forget; webhook failures never affect boot.
  for (const row of updated) {
    const target = parseRestoreTargetSummary(row.targetSummary);
    if (target?.hostKind === 'local' && target.path) {
      await removeInterruptedRestoreTemps(target.path);
    }
    fireRestoreFailureNotification(
      {
        restoreId: row.id,
        historyId: row.historyId ?? '',
        configId: row.configId,
        errorMessage: INTERRUPTED_RESTORE_MESSAGE,
        target: target ?? undefined,
        endedAt: now,
      },
      options.notifyFailure
    );
  }

  return updated.length;
}
