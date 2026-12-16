import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import {
  DEFAULT_STALE_RUNNING_MS,
  type RunningHistoryLike,
} from './stale-running';
import { RestoreConflictError } from './restore-errors';

function toMillis(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') {
    return value < 1e12 ? value * 1000 : value;
  }
  return new Date(value).getTime();
}

/**
 * Among running history rows, return the freshest non-stale one (if any).
 * Stale "running" rows do not block a new start (same cutoff as mark-stale-running).
 */
export function findActiveRunningEntry(
  entries: readonly RunningHistoryLike[],
  now: Date = new Date(),
  maxAgeMs: number = DEFAULT_STALE_RUNNING_MS
): RunningHistoryLike | null {
  const cutoff = now.getTime() - maxAgeMs;
  let best: RunningHistoryLike | null = null;
  let bestMs = -1;

  for (const entry of entries) {
    if (entry.status !== 'running') continue;
    const started = toMillis(entry.startTime);
    if (started < cutoff) continue;
    if (started >= bestMs) {
      best = entry;
      bestMs = started;
    }
  }

  return best;
}

export class BackupAlreadyRunningError extends Error {
  readonly historyId: string;
  readonly startTime: Date | string | number;

  constructor(historyId: string, startTime: Date | string | number) {
    super(`Backup is already running (history ${historyId})`);
    this.name = 'BackupAlreadyRunningError';
    this.historyId = historyId;
    this.startTime = startTime;
  }
}

/** A linked copy of this parent is running; do not rewrite the parent's output. */
export class LinkedCopyRunningError extends Error {
  readonly historyId: string;

  constructor(historyId: string) {
    super(
      `A linked copy of this backup is running (history ${historyId}); try again when it finishes`
    );
    this.name = 'LinkedCopyRunningError';
    this.historyId = historyId;
  }
}

export function isBackupAlreadyRunningError(
  error: unknown
): error is BackupAlreadyRunningError {
  return error instanceof BackupAlreadyRunningError;
}

/**
 * Throws BackupAlreadyRunningError if this config has a non-stale running history row.
 * Also refuses while a restore of the same config is in flight (in-process registry).
 */
export async function assertCanStartBackup(configId: string): Promise<void> {
  const activeRestore = findActiveRestoreEntry([...activeRestores.values()], configId);
  if (activeRestore) {
    throw new RestoreRunningForBackupError(activeRestore.historyId);
  }

  const running = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, configId),
      eq(backupHistory.status, 'running')
    ),
    columns: {
      id: true,
      status: true,
      startTime: true,
    },
  });

  const active = findActiveRunningEntry(running);
  if (active) {
    throw new BackupAlreadyRunningError(active.id, active.startTime);
  }
}

/**
 * Serialize the check-then-insert window for one config: two simultaneous
 * "run backup" requests otherwise both pass assertCanStartBackup before either
 * inserts the running history row. The DB check still handles other processes.
 */
export async function withBackupStartLock<T>(
  configId: string,
  fn: () => Promise<T>
): Promise<T> {
  const previous = startQueues.get(configId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => gate);
  startQueues.set(configId, tail);

  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (startQueues.get(configId) === tail) {
      startQueues.delete(configId);
    }
  }
}

export type ActiveRestore = {
  historyId: string;
  configId: string;
  /**
   * Every config whose target this restore writes. A linked copy restores the
   * parent's source, so both ids are reserved.
   */
  configIds: string[];
  startedAt: number;
  token: symbol;
};

// Instrumentation (scheduled runs) and each API route can load separate copies
// of this module; the lock registries must be shared or backup↔restore
// serialization fails open. Same pattern as run-control.ts / storage-stats.
type GlobalWithConcurrentRunLocks = typeof globalThis & {
  __lazybackupBackupStartQueues?: Map<string, Promise<void>>;
  __lazybackupActiveRestores?: Map<string, ActiveRestore>;
};
const concurrentRunGlobal = globalThis as GlobalWithConcurrentRunLocks;
const startQueues: Map<string, Promise<void>> =
  concurrentRunGlobal.__lazybackupBackupStartQueues ??
  (concurrentRunGlobal.__lazybackupBackupStartQueues = new Map<string, Promise<void>>());
const activeRestores: Map<string, ActiveRestore> =
  concurrentRunGlobal.__lazybackupActiveRestores ??
  (concurrentRunGlobal.__lazybackupActiveRestores = new Map<string, ActiveRestore>());

/** Pure helper: an in-flight restore that writes `configId`'s target, if any. */
export function findActiveRestoreEntry<T extends { configId: string; configIds?: string[] }>(
  entries: readonly T[],
  configId: string
): T | null {
  return (
    entries.find(
      (entry) =>
        entry.configId === configId || Boolean(entry.configIds?.includes(configId))
    ) ?? null
  );
}

export class RestoreAlreadyRunningError extends RestoreConflictError {
  readonly historyId: string;

  constructor(historyId: string) {
    super('A restore for this backup is already running');
    this.name = 'RestoreAlreadyRunningError';
    this.historyId = historyId;
  }
}

export class BackupRunningForRestoreError extends RestoreConflictError {
  readonly historyId: string;

  constructor(historyId: string) {
    super(`Cannot restore while a backup of this configuration is running (history ${historyId})`);
    this.name = 'BackupRunningForRestoreError';
    this.historyId = historyId;
  }
}

export class RestoreRunningForBackupError extends RestoreConflictError {
  readonly historyId: string;

  constructor(historyId: string) {
    super(`Cannot start a backup while a restore of this configuration is running (history ${historyId})`);
    this.name = 'RestoreRunningForBackupError';
    this.historyId = historyId;
  }
}

/** Either conflict that should answer "run backup" with HTTP 409. */
export function isBackupStartConflictError(
  error: unknown
): error is
  | BackupAlreadyRunningError
  | RestoreRunningForBackupError
  | LinkedCopyRunningError {
  return (
    isBackupAlreadyRunningError(error) ||
    error instanceof RestoreRunningForBackupError ||
    error instanceof LinkedCopyRunningError
  );
}

/**
 * Reserve a restore slot synchronously (so two requests cannot both pass),
 * then check for a live backup of the same config. Returns the release fn.
 */
export async function beginRestore(options: {
  historyId: string;
  configId: string;
  /**
   * Additional configs sharing the same restore target (a linked copy writes
   * its parent's source). Starting either backup is refused while this runs.
   */
  relatedConfigIds?: string[];
}): Promise<() => void> {
  const { historyId, configId } = options;
  const configIds = [
    ...new Set(
      [configId, ...(options.relatedConfigIds ?? [])].filter(
        (id): id is string => Boolean(id)
      )
    ),
  ];

  if (activeRestores.has(historyId)) {
    throw new RestoreAlreadyRunningError(historyId);
  }

  // Different runs of one config restore onto the same target (source path,
  // database, or volume). Letting two run at once interleaves writes to that
  // target, so serialize per config as well as per history row.
  const sameConfig = [...activeRestores.values()].find((entry) =>
    entry.configIds.some((id) => configIds.includes(id))
  );
  if (sameConfig) {
    throw new RestoreAlreadyRunningError(sameConfig.historyId);
  }

  const token = Symbol(historyId);
  activeRestores.set(historyId, {
    historyId,
    configId,
    configIds,
    startedAt: Date.now(),
    token,
  });

  try {
    const running = await db.query.backupHistory.findMany({
      where: and(
        inArray(backupHistory.configId, configIds),
        eq(backupHistory.status, 'running')
      ),
      columns: {
        id: true,
        status: true,
        startTime: true,
      },
    });
    const active = findActiveRunningEntry(running);
    if (active) {
      throw new BackupRunningForRestoreError(active.id);
    }
  } catch (error) {
    activeRestores.delete(historyId);
    throw error;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeRestores.get(historyId)?.token === token) {
      activeRestores.delete(historyId);
    }
  };
}

/** Test helper: drop all in-process restore reservations. */
export function resetRestoreLocksForTests(): void {
  activeRestores.clear();
}
