/**
 * Startup reconciliation for linked copies ("3-2-1").
 *
 * The automatic trigger is fire-and-forget after the parent writes its success
 * row. If the app restarts (or crashes) in that window, no copy ever runs. On
 * startup we look for enabled copies whose parent succeeded recently and that
 * have not run since; those are replayed through the same `runLinkedCopyNow`
 * path the trigger uses.
 *
 * Pure (no DB / Node imports) so the eligibility rules are testable on their
 * own and match `linkedCopyTriggerSkipReason`.
 */

/** How long a missed copy stays eligible for startup reconciliation. */
export const LINKED_COPY_RECONCILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Wait after startup so migrations/cron settle before replaying copies. */
export const LINKED_COPY_RECONCILE_START_DELAY_MS = 30_000;

export type LinkedCopyReconcileEntry = {
  copy: { id: string; name: string };
  parent: {
    id: string;
    name: string;
    destinationKind?: string | null;
    /** A parent that is itself a copy never triggers copies (no chains). */
    copyOfConfigId?: string | null;
  };
  /** Non-stale `running` row on the parent. */
  parentRunning: boolean;
  /** Non-stale `running` row on the copy. */
  copyRunning: boolean;
  /** Latest successful parent run that still has an artifact. */
  parentRun: {
    id: string;
    startTime: Date | string | number;
    endTime: Date | string | number | null;
  } | null;
  /** Latest run start of the copy (any status), or null when it never ran. */
  copyLatestStart: Date | string | number | null;
};

export type LinkedCopyReconcilePlanItem = {
  copyId: string;
  copyName: string;
  parentId: string;
  parentName: string;
  /** The parent success run whose output the copy must re-land. */
  parentHistoryId: string;
};

function toMillis(value: Date | string | number | null | undefined): number | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

/** Why this entry is not replayed (null when it is). */
export function linkedCopyReconcileSkipReason(
  entry: LinkedCopyReconcileEntry,
  now: Date = new Date(),
  maxAgeMs: number = LINKED_COPY_RECONCILE_MAX_AGE_MS
): string | null {
  if (entry.parent.copyOfConfigId) return 'linked copies do not chain';
  if ((entry.parent.destinationKind || 'local') === 'peer') {
    return 'parent destination is a Bro Space peer';
  }
  if (entry.parentRunning) return 'parent is running';
  if (entry.copyRunning) return 'copy is already running';
  if (!entry.parentRun) return 'parent has no successful run with an artifact';

  const finishedAt = toMillis(entry.parentRun.endTime ?? entry.parentRun.startTime);
  if (finishedAt == null) return 'parent run has no readable finish time';
  if (now.getTime() - finishedAt > maxAgeMs) {
    return 'parent success is older than the reconciliation window';
  }

  const copyStartedAt = toMillis(entry.copyLatestStart);
  if (copyStartedAt != null && copyStartedAt >= finishedAt) {
    return 'copy already ran after this parent success';
  }
  return null;
}

/**
 * Copies to replay at startup, oldest parent success first so a backlog runs in
 * the order the parent runs happened.
 */
export function planLinkedCopyReconciliation(
  entries: readonly LinkedCopyReconcileEntry[],
  now: Date = new Date(),
  maxAgeMs: number = LINKED_COPY_RECONCILE_MAX_AGE_MS
): LinkedCopyReconcilePlanItem[] {
  const plan: Array<LinkedCopyReconcilePlanItem & { finishedAt: number }> = [];
  for (const entry of entries) {
    if (linkedCopyReconcileSkipReason(entry, now, maxAgeMs) !== null) continue;
    const finishedAt = toMillis(entry.parentRun!.endTime ?? entry.parentRun!.startTime)!;
    plan.push({
      copyId: entry.copy.id,
      copyName: entry.copy.name,
      parentId: entry.parent.id,
      parentName: entry.parent.name,
      parentHistoryId: entry.parentRun!.id,
      finishedAt,
    });
  }
  plan.sort((a, b) => a.finishedAt - b.finishedAt);
  return plan.map(({ finishedAt: _finishedAt, ...item }) => item);
}
