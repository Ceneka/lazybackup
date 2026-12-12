import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { findActiveRunningEntry } from './concurrent-run';
import {
  LINKED_COPY_RECONCILE_MAX_AGE_MS,
  LINKED_COPY_RECONCILE_START_DELAY_MS,
  planLinkedCopyReconciliation,
  type LinkedCopyReconcileEntry,
  type LinkedCopyReconcilePlanItem,
} from './linked-copy-reconcile-plan';

export * from './linked-copy-reconcile-plan';

export type LinkedCopyReconcileDeps = {
  /** Everything startup needs to decide, loaded fresh for the idempotent re-check. */
  loadEntries: () => Promise<LinkedCopyReconcileEntry[]>;
  /** Runs one copy; defaults to the same path as the post-parent trigger. */
  runCopy: (item: LinkedCopyReconcilePlanItem) => Promise<unknown>;
  now?: () => Date;
  delay?: (ms: number) => Promise<void>;
};

export type LinkedCopyReconcileResult = {
  ran: string[];
  failures: Array<{ id: string; name: string; error: string }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
};

const RECONCILE_HISTORY_COLUMNS = {
  id: true,
  status: true,
  startTime: true,
} as const;

async function activeRunningRow(configId: string) {
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, configId),
      eq(backupHistory.status, 'running')
    ),
    columns: RECONCILE_HISTORY_COLUMNS,
  });
  return findActiveRunningEntry(rows);
}

async function loadLinkedCopyReconcileEntries(): Promise<
  LinkedCopyReconcileEntry[]
> {
  const copies = await db.query.backupConfigs.findMany({
    where: and(
      eq(backupConfigs.enabled, true),
      isNotNull(backupConfigs.copyOfConfigId)
    ),
    columns: { id: true, name: true, copyOfConfigId: true },
  });

  const entries: LinkedCopyReconcileEntry[] = [];
  for (const copy of copies) {
    const parent = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, copy.copyOfConfigId!),
      columns: {
        id: true,
        name: true,
        destinationKind: true,
        copyOfConfigId: true,
      },
    });
    // Cascade deletes copy rows, but a race must not break startup.
    if (!parent) continue;

    const [parentRun, copyLatest, parentRunning, copyRunning] = await Promise.all([
      db.query.backupHistory.findFirst({
        where: and(
          eq(backupHistory.configId, parent.id),
          eq(backupHistory.status, 'success'),
          eq(backupHistory.artifactRemoved, false),
          isNotNull(backupHistory.artifactPath)
        ),
        columns: { id: true, startTime: true, endTime: true },
        orderBy: [desc(backupHistory.startTime)],
      }),
      db.query.backupHistory.findFirst({
        where: eq(backupHistory.configId, copy.id),
        columns: { startTime: true },
        orderBy: [desc(backupHistory.startTime)],
      }),
      activeRunningRow(parent.id),
      activeRunningRow(copy.id),
    ]);

    entries.push({
      copy: { id: copy.id, name: copy.name },
      parent: {
        id: parent.id,
        name: parent.name,
        destinationKind: parent.destinationKind,
        copyOfConfigId: parent.copyOfConfigId,
      },
      parentRunning: Boolean(parentRunning),
      copyRunning: Boolean(copyRunning),
      parentRun: parentRun
        ? {
            id: parentRun.id,
            startTime: parentRun.startTime,
            endTime: parentRun.endTime,
          }
        : null,
      copyLatestStart: copyLatest?.startTime ?? null,
    });
  }
  return entries;
}

function delayUnref(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function defaultLinkedCopyReconcileDeps(): LinkedCopyReconcileDeps {
  return {
    loadEntries: loadLinkedCopyReconcileEntries,
    runCopy: async (item) => {
      // Same code path as the post-parent trigger: reserve the history row with
      // the merged restore snapshot, then execute. `runLinkedCopyNow` records a
      // failed run when it cannot start, so nothing is dropped silently.
      const { runLinkedCopyNow } = await import('./linked-copy-runner');
      return runLinkedCopyNow(item.copyId, {
        parentHistoryId: item.parentHistoryId,
      });
    },
    now: () => new Date(),
    delay: delayUnref,
  };
}

/**
 * Replay linked copies missed between a parent success and a restart, one at a
 * time. Before each run the state is re-read, so a copy the normal trigger has
 * already started (or a parent that started again) is skipped instead of
 * running twice. Never throws.
 */
export async function reconcileLinkedCopies(
  options: {
    deps?: LinkedCopyReconcileDeps;
    delayMs?: number;
    maxAgeMs?: number;
  } = {}
): Promise<LinkedCopyReconcileResult> {
  const result: LinkedCopyReconcileResult = { ran: [], failures: [], skipped: [] };
  const deps = options.deps ?? defaultLinkedCopyReconcileDeps();
  const now = deps.now ?? (() => new Date());
  const maxAgeMs = options.maxAgeMs ?? LINKED_COPY_RECONCILE_MAX_AGE_MS;

  try {
    await (deps.delay ?? delayUnref)(options.delayMs ?? LINKED_COPY_RECONCILE_START_DELAY_MS);

    const initialPlan = planLinkedCopyReconciliation(
      await deps.loadEntries(),
      now(),
      maxAgeMs
    );
    if (initialPlan.length === 0) return result;

    for (const item of initialPlan) {
      // Idempotent: the post-parent trigger, a manual run, or the previous
      // iteration may have covered this copy while we waited.
      const freshPlan = planLinkedCopyReconciliation(
        await deps.loadEntries(),
        now(),
        maxAgeMs
      );
      const pending = freshPlan.find((fresh) => fresh.copyId === item.copyId);
      if (!pending) {
        result.skipped.push({
          id: item.copyId,
          name: item.copyName,
          reason: 'already covered by a later run',
        });
        continue;
      }

      try {
        await deps.runCopy(pending);
        result.ran.push(item.copyId);
        console.log(
          `Linked copies: reconciled copy "${item.copyName}" from parent run ${item.parentHistoryId}`
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Linked copy reconciliation for "${item.copyName}" failed:`, error);
        result.failures.push({ id: item.copyId, name: item.copyName, error: message });
      }
    }
  } catch (error) {
    console.error('Linked copy reconciliation could not run:', error);
  }

  return result;
}

let reconcileStarted = false;

/**
 * Fire-and-forget startup hook (instrumentation). Runs once per process after
 * a ~30 s delay, like the missed-backup catch-up.
 */
export async function startLinkedCopyReconciliation(): Promise<void> {
  if (reconcileStarted) return;
  reconcileStarted = true;
  await reconcileLinkedCopies();
}
