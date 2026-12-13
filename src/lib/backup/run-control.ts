/**
 * In-process registry of running backups, keyed by history id.
 *
 * A run registers an AbortController when it starts and removes it in its
 * `finally`. `POST /api/history/:id/cancel` (and the MCP `cancel_run` tool)
 * aborts that controller, which kills the child processes a run spawns (rsync,
 * scp, ssh streams, database dumps, docker tar, git clone, S3/peer transfers)
 * and makes the run fail with a clear "Cancelled by user" message.
 *
 * Signals carry their reason (`BackupCancelledError`) so async catch blocks can
 * tell a user cancel from a per-backup time limit without a second lookup.
 */

export type RunAbortReason = 'user' | 'timeout';

/** Exact stored errorMessage for a run stopped from the UI/API/MCP. */
export const RUN_CANCELLED_BY_USER_MESSAGE = 'Cancelled by user';

/** Exact stored errorMessage for a run stopped by its time limit. */
export function formatRunTimeoutMessage(minutes: number): string {
  return `Cancelled: run exceeded its time limit of ${minutes} min`;
}

export class BackupCancelledError extends Error {
  readonly reason: RunAbortReason;
  readonly timeoutMinutes?: number;

  constructor(reason: RunAbortReason, timeoutMinutes?: number) {
    super(
      reason === 'timeout'
        ? formatRunTimeoutMessage(timeoutMinutes ?? 0)
        : RUN_CANCELLED_BY_USER_MESSAGE
    );
    this.name = 'BackupCancelledError';
    this.reason = reason;
    if (timeoutMinutes != null) this.timeoutMinutes = timeoutMinutes;
  }
}

export type RunControlHandle = {
  /** Signal to thread through the run. */
  signal: AbortSignal;
  /** True when this call created the entry (only it may finish it). */
  owned: boolean;
  /** Remove the entry (no-op for a handle that reused an existing run). */
  finish: () => void;
};

type RunControlEntry = {
  historyId: string;
  controller: AbortController;
  startedAt: number;
  token: symbol;
  timeoutMinutes: number | null;
  timer: ReturnType<typeof setTimeout> | null;
};

// Instrumentation (scheduled runs) and each API route can load separate copies
// of this module; the registry must be shared or `POST …/cancel` would look in
// an empty map. Same pattern as storage-stats / backup-events.
type GlobalWithRunControl = typeof globalThis & {
  __lazybackupRunControl?: Map<string, RunControlEntry>;
};
const runControlGlobal = globalThis as GlobalWithRunControl;
const activeRuns: Map<string, RunControlEntry> =
  runControlGlobal.__lazybackupRunControl ??
  (runControlGlobal.__lazybackupRunControl = new Map<string, RunControlEntry>());

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

function finishEntry(entry: RunControlEntry): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  if (activeRuns.get(entry.historyId)?.token === entry.token) {
    activeRuns.delete(entry.historyId);
  }
}

/**
 * Register a run (or reuse the registration of an enclosing runner, e.g. a
 * linked copy delegating a path transfer to `executeBackup`).
 *
 * `timeoutMinutes` is the per-backup time limit (null = none). `timeoutMs` is a
 * short override used by tests instead of waiting a real minute.
 */
export function acquireRunControl(
  historyId: string,
  options: { timeoutMinutes?: number | null; timeoutMs?: number | null } = {}
): RunControlHandle {
  const existing = activeRuns.get(historyId);
  if (existing) {
    return { signal: existing.controller.signal, owned: false, finish: () => {} };
  }

  const controller = new AbortController();
  const timeoutMinutes =
    options.timeoutMinutes != null && options.timeoutMinutes > 0
      ? Math.floor(options.timeoutMinutes)
      : null;
  const entry: RunControlEntry = {
    historyId,
    controller,
    startedAt: Date.now(),
    token: Symbol(historyId),
    timeoutMinutes,
    timer: null,
  };
  activeRuns.set(historyId, entry);

  const timeoutMs =
    options.timeoutMs != null
      ? options.timeoutMs
      : timeoutMinutes != null
        ? timeoutMinutes * 60_000
        : null;
  if (timeoutMs != null && timeoutMs > 0) {
    entry.timer = setTimeout(() => {
      triggerRunTimeout(historyId, timeoutMinutes ?? undefined);
    }, timeoutMs);
    unrefTimer(entry.timer);
  }

  return {
    signal: controller.signal,
    owned: true,
    finish: () => finishEntry(entry),
  };
}

/** Stop a run from the operator's request. Returns false when it is not active. */
export function cancelRun(historyId: string): boolean {
  const entry = activeRuns.get(historyId);
  if (!entry) return false;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new BackupCancelledError('user'));
  }
  return true;
}

/** Abort a run because it exceeded its configured time limit. */
export function triggerRunTimeout(
  historyId: string,
  timeoutMinutes?: number
): boolean {
  const entry = activeRuns.get(historyId);
  if (!entry) return false;
  if (!entry.controller.signal.aborted) {
    const minutes = timeoutMinutes ?? entry.timeoutMinutes ?? 0;
    entry.controller.abort(new BackupCancelledError('timeout', minutes));
  }
  return true;
}

/** The cancellation error a run should fail with, or null when not aborted. */
export function cancellationErrorFromSignal(
  signal: AbortSignal | null | undefined
): BackupCancelledError | null {
  if (!signal?.aborted) return null;
  return signal.reason instanceof BackupCancelledError
    ? signal.reason
    : new BackupCancelledError('user');
}

/** True when this history id is running in this process. */
export function isRunActive(historyId: string): boolean {
  return activeRuns.has(historyId);
}

/** Active run count (tests / diagnostics). */
export function activeRunCount(): number {
  return activeRuns.size;
}

/** Test helper: drop every registration and timer. */
export function resetRunControlForTests(): void {
  for (const entry of activeRuns.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  activeRuns.clear();
}
