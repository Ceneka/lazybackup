import { backupHistory } from '@/lib/db/schema';
import { and, desc, eq, inArray, lt } from 'drizzle-orm';

export type RunRetryState = 'pending' | 'scheduled' | 'recovered' | 'exhausted';

export const ACTIVE_RETRY_STATES: RunRetryState[] = ['pending', 'scheduled'];

export type LookupRetryState = RunRetryState | 'missing' | null;

type RuntimeDb = (typeof import('@/lib/db'))['db'];

export type FailureNotificationInput = {
  historyId: string;
  errorMessage: string;
  configId?: string | null;
  backupName?: string | null;
  retryAttempts?: number;
};

export type FailureNotifier = (
  input: FailureNotificationInput
) => void | Promise<void>;

async function resolveDatabase(database?: RuntimeDb): Promise<RuntimeDb> {
  return database ?? (await import('@/lib/db')).db;
}

async function dispatchFailureNotification(
  notifyFailure: FailureNotifier | undefined,
  input: FailureNotificationInput
): Promise<void> {
  if (notifyFailure) {
    await notifyFailure(input);
    return;
  }
  // Fire-and-forget, same contract as updateBackupHistoryFailure: webhook
  // failures never block or fail a run.
  void import('@/lib/notify/failure-webhook')
    .then(({ notifyBackupFailure }) => notifyBackupFailure(input))
    .catch((notifyError) => {
      console.error('Failure webhook notify error:', notifyError);
    });
}

/**
 * A successful run of `configId` resolves every earlier deferred failure of
 * that config: the retry (or a manual run) proved the backup works again.
 */
export async function recoverRetryFailuresForSuccess(options: {
  configId: string;
  successHistoryId: string;
  successStartTime: Date;
  database?: RuntimeDb;
}): Promise<number> {
  const database = await resolveDatabase(options.database);
  const updated = await database
    .update(backupHistory)
    .set({
      retryState: 'recovered',
      recoveredByHistoryId: options.successHistoryId,
      retryAt: null,
    })
    .where(
      and(
        eq(backupHistory.configId, options.configId),
        inArray(backupHistory.retryState, ACTIVE_RETRY_STATES),
        lt(backupHistory.startTime, options.successStartTime)
      )
    )
    .returning({ id: backupHistory.id });
  return updated.length;
}

/**
 * Resolve earlier pending/scheduled failures of a config as exhausted.
 * `notifyLatest` fires the failure webhook for the newest resolved row when the
 * newer failure did not notify (operator cancel); otherwise the newer failure
 * already carries the alert.
 */
export async function exhaustOlderRetryFailures(options: {
  configId: string;
  beforeStartTime: Date;
  notifyLatest?: boolean;
  backupName?: string | null;
  notifyFailure?: FailureNotifier;
  database?: RuntimeDb;
}): Promise<{ exhausted: number; notifiedHistoryId: string | null }> {
  const database = await resolveDatabase(options.database);
  const rows = await database
    .select({
      id: backupHistory.id,
      errorMessage: backupHistory.errorMessage,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.configId, options.configId),
        inArray(backupHistory.retryState, ACTIVE_RETRY_STATES),
        lt(backupHistory.startTime, options.beforeStartTime)
      )
    )
    .orderBy(desc(backupHistory.startTime));

  if (rows.length === 0) {
    return { exhausted: 0, notifiedHistoryId: null };
  }

  await database
    .update(backupHistory)
    .set({ retryState: 'exhausted', retryAt: null })
    .where(
      inArray(
        backupHistory.id,
        rows.map((row) => row.id)
      )
    );

  let notifiedHistoryId: string | null = null;
  if (options.notifyLatest) {
    const latest = rows[0]!;
    notifiedHistoryId = latest.id;
    await dispatchFailureNotification(options.notifyFailure, {
      historyId: latest.id,
      errorMessage: latest.errorMessage ?? '',
      configId: options.configId,
      backupName: options.backupName,
      retryAttempts: Math.max(0, rows.length - 1),
    });
  }

  return { exhausted: rows.length, notifiedHistoryId };
}

/** Controller scheduled a retry: persist when it is due. */
export async function markHistoryRetryScheduled(
  historyId: string,
  retryAt: Date,
  options?: { database?: RuntimeDb }
): Promise<boolean> {
  const database = await resolveDatabase(options?.database);
  const updated = await database
    .update(backupHistory)
    .set({ retryState: 'scheduled', retryAt })
    .where(
      and(
        eq(backupHistory.id, historyId),
        inArray(backupHistory.retryState, ACTIVE_RETRY_STATES)
      )
    )
    .returning({ id: backupHistory.id });
  return updated.length > 0;
}

export type FinalizeHistoryRetryFailureInput = {
  historyId: string;
  configId: string;
  backupName?: string | null;
  errorMessage?: string | null;
  /** Retries already performed in the chain (0 = never retried). */
  retryAttempts: number;
  /** Fire the failure webhook for this row. */
  notify: boolean;
  /** Retry was scheduled but abandoned before running: mark exhausted. */
  forceExhausted?: boolean;
  /** Resolve older active rows of the same config too (default true). */
  resolveOlder?: boolean;
  database?: RuntimeDb;
  notifyFailure?: FailureNotifier;
};

/**
 * Terminal outcome for a deferred failure whose retry chain stopped:
 * persist exhausted (or NULL when never retried), resolve older chain rows as
 * exhausted, and optionally fire the failure webhook. Idempotent: a row already
 * recovered/exhausted (or gone) is left alone and never alerts twice.
 */
export async function finalizeHistoryRetryFailure(
  input: FinalizeHistoryRetryFailureInput
): Promise<{ applied: boolean; notified: boolean }> {
  const database = await resolveDatabase(input.database);
  const row = await database.query.backupHistory.findFirst({
    where: eq(backupHistory.id, input.historyId),
    columns: {
      id: true,
      configId: true,
      startTime: true,
      errorMessage: true,
      retryState: true,
    },
  });
  if (!row) return { applied: false, notified: false };
  if (
    !row.retryState ||
    !ACTIVE_RETRY_STATES.includes(row.retryState)
  ) {
    return { applied: false, notified: false };
  }

  const nextState: RunRetryState | null =
    input.forceExhausted || input.retryAttempts > 0 ? 'exhausted' : null;
  const updated = await database
    .update(backupHistory)
    .set({ retryState: nextState, retryAt: null })
    .where(
      and(
        eq(backupHistory.id, input.historyId),
        inArray(backupHistory.retryState, ACTIVE_RETRY_STATES)
      )
    )
    .returning({ id: backupHistory.id });
  if (updated.length === 0) return { applied: false, notified: false };

  if (input.resolveOlder !== false) {
    await exhaustOlderRetryFailures({
      configId: row.configId,
      beforeStartTime: new Date(row.startTime),
      database,
    });
  }

  if (input.notify) {
    await dispatchFailureNotification(input.notifyFailure, {
      historyId: input.historyId,
      errorMessage: input.errorMessage ?? row.errorMessage ?? '',
      configId: input.configId || row.configId,
      backupName: input.backupName,
      retryAttempts: input.retryAttempts,
    });
    return { applied: true, notified: true };
  }

  return { applied: true, notified: false };
}

/** Current retry lifecycle state of a history row (for newer-run checks). */
export async function lookupHistoryRetryState(
  historyId: string,
  options?: { database?: RuntimeDb }
): Promise<LookupRetryState> {
  const database = await resolveDatabase(options?.database);
  const row = await database.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    columns: { retryState: true },
  });
  if (!row) return 'missing';
  return row.retryState ?? null;
}

const ORPHANED_RETRY_NOTIFY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Startup reconciliation: retry timers live in process memory, so a restart
 * leaves deferred failures pending/scheduled with nobody to decide them. Mark
 * every leftover active row exhausted and fire one failure webhook per config
 * for its newest row when that failure ended within the last 24 hours.
 * Idempotent: rows are only selected/marked while still active.
 */
export async function reconcileOrphanedRetryFailures(
  options: {
    database?: RuntimeDb;
    now?: Date;
    notifyFailure?: FailureNotifier;
  } = {}
): Promise<{ marked: number; notified: number }> {
  const database = await resolveDatabase(options.database);
  const now = options.now ?? new Date();

  const rows = await database
    .select({
      id: backupHistory.id,
      configId: backupHistory.configId,
      startTime: backupHistory.startTime,
      endTime: backupHistory.endTime,
      errorMessage: backupHistory.errorMessage,
    })
    .from(backupHistory)
    .where(inArray(backupHistory.retryState, ACTIVE_RETRY_STATES))
    .orderBy(desc(backupHistory.startTime));

  if (rows.length === 0) return { marked: 0, notified: 0 };

  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = groups.get(row.configId);
    if (list) list.push(row);
    else groups.set(row.configId, [row]);
  }

  let marked = 0;
  let notified = 0;

  for (const [configId, group] of groups) {
    const ids = group.map((row) => row.id);
    const updated = await database
      .update(backupHistory)
      .set({ retryState: 'exhausted', retryAt: null })
      .where(
        and(
          inArray(backupHistory.id, ids),
          inArray(backupHistory.retryState, ACTIVE_RETRY_STATES)
        )
      )
      .returning({ id: backupHistory.id });
    marked += updated.length;
    if (updated.length === 0) continue;

    const latest = group[0]!;
    const endedAt = latest.endTime ? new Date(latest.endTime) : null;
    const withinWindow =
      endedAt != null &&
      now.getTime() - endedAt.getTime() < ORPHANED_RETRY_NOTIFY_WINDOW_MS;
    if (!withinWindow) continue;

    await dispatchFailureNotification(options.notifyFailure, {
      historyId: latest.id,
      errorMessage: latest.errorMessage ?? '',
      configId,
      retryAttempts: Math.max(0, group.length - 1),
    });
    notified += 1;
  }

  return { marked, notified };
}
