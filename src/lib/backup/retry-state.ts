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

export type PersistedActiveRetryFailure = {
  historyId: string;
  configId: string;
  startedAt: Date;
  endedAt: Date | null;
  errorMessage: string | null;
  retryState: 'pending' | 'scheduled';
  retryAt: Date | null;
  /** Automatic retries already performed in this row's chain (0 = original). */
  retryAttempts: number;
};

function asDate(value: Date | number | string | null | undefined): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'number') {
    // Timestamp columns are stored in seconds.
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Active (pending/scheduled) failed rows left in the DB, newest first. The
 * startup retry resume uses this to re-arm timers or resolve chains after a
 * restart.
 */
export async function loadActiveRetryFailures(options?: {
  database?: RuntimeDb;
}): Promise<PersistedActiveRetryFailure[]> {
  const database = await resolveDatabase(options?.database);
  const rows = await database
    .select({
      id: backupHistory.id,
      configId: backupHistory.configId,
      startTime: backupHistory.startTime,
      endTime: backupHistory.endTime,
      errorMessage: backupHistory.errorMessage,
      retryState: backupHistory.retryState,
      retryAt: backupHistory.retryAt,
      retryAttempt: backupHistory.retryAttempt,
    })
    .from(backupHistory)
    .where(inArray(backupHistory.retryState, ACTIVE_RETRY_STATES))
    .orderBy(desc(backupHistory.startTime));

  return rows.flatMap((row) => {
    if (row.retryState !== 'pending' && row.retryState !== 'scheduled') {
      return [];
    }
    const startedAt = asDate(row.startTime);
    if (!startedAt) return [];
    return [
      {
        historyId: row.id,
        configId: row.configId,
        startedAt,
        endedAt: asDate(row.endTime),
        errorMessage: row.errorMessage ?? null,
        retryState: row.retryState,
        retryAt: asDate(row.retryAt),
        retryAttempts: Math.max(0, Math.trunc(row.retryAttempt ?? 0)),
      },
    ];
  });
}

/**
 * Mark specific active retry rows exhausted without notifying (older rows of
 * a chain superseded by the newest active failure at startup).
 */
export async function exhaustRetryFailuresByIds(
  historyIds: readonly string[],
  options?: { database?: RuntimeDb }
): Promise<number> {
  if (historyIds.length === 0) return 0;
  const database = await resolveDatabase(options?.database);
  const updated = await database
    .update(backupHistory)
    .set({ retryState: 'exhausted', retryAt: null })
    .where(
      and(
        inArray(backupHistory.id, [...historyIds]),
        inArray(backupHistory.retryState, ACTIVE_RETRY_STATES)
      )
    )
    .returning({ id: backupHistory.id });
  return updated.length;
}
