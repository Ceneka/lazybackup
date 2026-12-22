import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import {
  assertCanStartBackup,
  findActiveRunningEntry,
  getActiveStoreRepair,
  LinkedCopyRunningError,
  StoreRepairRunningError,
  withBackupStartLock,
} from './concurrent-run';
import { createBackupHistoryEntry, updateBackupHistoryFailure } from './history';
import {
  buildLinkedCopyLogHeader,
  buildLinkedCopySnapshot,
  type LinkedCopyLogInfo,
} from './linked-copy';
import { parseRestoreSnapshot } from './restore-snapshot';
import {
  executeLinkedCopy,
  type BackupConfigWithEndpoints,
  type LinkedCopyParentRun,
} from './index';

const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const;

/** A copy could not start (missing parent run, parent busy, not a copy). */
export class LinkedCopyStartError extends Error {
  readonly status: number;
  /** Machine-readable cause, e.g. `parent-running` for the soft skip. */
  readonly reason: string | null;

  constructor(message: string, status = 400, reason: string | null = null) {
    super(message);
    this.name = 'LinkedCopyStartError';
    this.status = status;
    this.reason = reason;
  }
}

/**
 * The parent started again before the copy could reserve its history row. No
 * bytes were sent, but the 3-2-1 copy is still missing: record it in History
 * (and fire the normal failure webhook) instead of dropping it silently.
 */
export const LINKED_COPY_PARENT_RUNNING_SKIP_MESSAGE =
  'Skipped: the parent started again before this copy could run. The next successful parent run will be copied.';

function linkedCopyStartSkipMessage(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Skipped: the copy could not start (${reason}). The next successful parent run will be copied.`;
}

export type LinkedCopyTriggerParent = {
  id: string;
  name: string;
  destinationKind?: string | null;
  copyOfConfigId?: string | null;
};

/**
 * Why this parent run must not trigger copies. Pure so tests can cover the
 * "only after a successful, non-Bro, non-copy parent run" rule without DB.
 */
export function linkedCopyTriggerSkipReason(
  parent: LinkedCopyTriggerParent,
  parentStatus: 'success' | 'failed' | 'running'
): string | null {
  if (parentStatus !== 'success') return 'parent run did not succeed';
  if (parent.copyOfConfigId) return 'linked copies do not chain';
  if ((parent.destinationKind || 'local') === 'peer') {
    return 'parent destination is a Bro Space peer';
  }
  return null;
}

export type LinkedCopyTriggerDeps = {
  listEnabledCopies: (
    parentConfigId: string
  ) => Promise<Array<{ id: string; name: string }>>;
  runOne: (copyId: string, parentHistoryId: string) => Promise<unknown>;
};

async function listEnabledCopies(parentConfigId: string) {
  return db.query.backupConfigs.findMany({
    where: and(
      eq(backupConfigs.copyOfConfigId, parentConfigId),
      eq(backupConfigs.enabled, true)
    ),
    columns: { id: true, name: true },
    orderBy: [asc(backupConfigs.createdAt)],
  });
}

export type LinkedCopyTriggerResult = {
  ran: string[];
  failures: Array<{ id: string; name: string; error: string }>;
  skippedReason?: string;
};

/**
 * Run a parent's enabled copies sequentially after a successful run. Each copy
 * is isolated: one failure is logged and the next copy still runs. Never throws
 * to the caller (the parent run is already complete).
 */
export async function triggerLinkedCopies(options: {
  parentConfig: LinkedCopyTriggerParent;
  parentHistoryId: string;
  parentStatus: 'success' | 'failed' | 'running';
  deps?: LinkedCopyTriggerDeps;
}): Promise<LinkedCopyTriggerResult> {
  const skippedReason = linkedCopyTriggerSkipReason(
    options.parentConfig,
    options.parentStatus
  );
  if (skippedReason) {
    return { ran: [], failures: [], skippedReason };
  }

  const deps: LinkedCopyTriggerDeps = options.deps ?? {
    listEnabledCopies,
    runOne: (copyId, parentHistoryId) =>
      runLinkedCopyNow(copyId, { parentHistoryId }),
  };

  let copies: Array<{ id: string; name: string }>;
  try {
    copies = await deps.listEnabledCopies(options.parentConfig.id);
  } catch (error) {
    console.error('Could not list linked copies:', error);
    return { ran: [], failures: [] };
  }

  const result: LinkedCopyTriggerResult = { ran: [], failures: [] };
  for (const copy of copies) {
    try {
      await deps.runOne(copy.id, options.parentHistoryId);
      result.ran.push(copy.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Linked copy "${copy.name}" failed:`, error);
      result.failures.push({ id: copy.id, name: copy.name, error: message });
    }
  }
  return result;
}

type PreparedLinkedCopy = {
  copy: BackupConfigWithEndpoints;
  parent: LinkedCopyParentRun;
  historyId: string;
};

type LinkedCopyContext = {
  copy: BackupConfigWithEndpoints;
  parent: BackupConfigWithEndpoints;
  parentRun: Awaited<ReturnType<typeof loadParentRun>>;
  parentSnapshot: ReturnType<typeof parseRestoreSnapshot>;
  snapshot: ReturnType<typeof buildLinkedCopySnapshot>;
};

/**
 * Load and validate everything a copy needs from its parent run, *without*
 * caring whether the parent is currently running. Kept separate so a skipped
 * copy can still persist the same merged restore snapshot as a real run.
 */
async function loadLinkedCopyContext(
  copyId: string,
  options: { parentHistoryId?: string }
): Promise<LinkedCopyContext> {
  const copy = (await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, copyId),
    with: backupWithEndpoints,
  })) as BackupConfigWithEndpoints | undefined;
  if (!copy) {
    throw new LinkedCopyStartError('Linked copy backup not found', 404);
  }
  if (!copy.copyOfConfigId) {
    throw new LinkedCopyStartError('This backup is not a linked copy', 400);
  }

  const parent = (await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, copy.copyOfConfigId),
    with: backupWithEndpoints,
  })) as BackupConfigWithEndpoints | undefined;
  if (!parent) {
    throw new LinkedCopyStartError(
      'The parent backup of this copy no longer exists',
      400
    );
  }
  if (parent.copyOfConfigId) {
    throw new LinkedCopyStartError('Linked copies do not chain', 400);
  }
  if ((parent.destinationKind || 'local') === 'peer') {
    throw new LinkedCopyStartError(
      'Cannot copy from a Bro Space destination; run the parent again with a local, server or S3 destination',
      400
    );
  }

  const parentRun = await loadParentRun(parent, options.parentHistoryId);
  const parentSnapshot = parseRestoreSnapshot(parentRun.configSnapshot);
  const snapshot = buildLinkedCopySnapshot({
    parentSnapshot,
    parentConfig: parent,
    copyConfig: copy,
    parentHistoryId: parentRun.id,
    copyOfConfigId: parent.id,
  });

  return { copy, parent, parentRun, parentSnapshot, snapshot };
}

/**
 * Validate and reserve a copy run against a specific parent run (automatic
 * trigger) or the parent's latest successful run with a live artifact (manual
 * "Run now"). Creates the history row with the merged restore snapshot.
 */
export async function prepareLinkedCopyRun(
  copyId: string,
  options: { parentHistoryId?: string } = {}
): Promise<PreparedLinkedCopy> {
  const context = await loadLinkedCopyContext(copyId, options);
  const { copy, parent, parentRun, parentSnapshot } = context;

  await assertParentNotRunning(parent);

  // Serialize with the parent's start path: while this lock is held the parent
  // cannot start, and once the copy's running row exists the parent's own
  // `assertLinkedCopiesIdle` refuses. (Copy execution continues after release.)
  const historyEntry = await withBackupStartLock(parent.id, async () => {
    // A store repair of the parent is exclusive: the copy reads the parent's
    // destination output while repair retires damaged indexes/uploads salvage.
    const parentRepair = getActiveStoreRepair(parent.id);
    if (parentRepair) {
      throw new StoreRepairRunningError(parentRepair.repairId);
    }
    await assertParentNotRunning(parent);
    return withBackupStartLock(copy.id, async () => {
      await assertCanStartBackup(copy.id);
      return createBackupHistoryEntry(copy.id, {
        backupName: copy.name,
        configSnapshot: context.snapshot,
      });
    });
  });

  return {
    copy,
    parent: {
      parentConfig: parent,
      parentSnapshot,
      parentRun: {
        id: parentRun.id,
        artifactPath: parentRun.artifactPath!,
        artifactSha256: parentRun.artifactSha256,
        totalSize: parentRun.totalSize,
        artifactSize: parentRun.artifactSize,
      },
    },
    historyId: historyEntry.id,
  };
}

/**
 * Persist a failed copy run when the automatic trigger/reconciliation could
 * not even reserve its history row. Uses the real merged snapshot so History
 * links it to the parent run it was supposed to copy. Never throws.
 */
async function recordLinkedCopyStartFailure(
  copyId: string,
  options: { parentHistoryId?: string },
  error: unknown
): Promise<void> {
  try {
    const context = await loadLinkedCopyContext(copyId, options);
    const parentRunning =
      error instanceof LinkedCopyStartError && error.reason === 'parent-running';
    const errorMessage = parentRunning
      ? LINKED_COPY_PARENT_RUNNING_SKIP_MESSAGE
      : linkedCopyStartSkipMessage(error);
    const logInfo: LinkedCopyLogInfo = {
      parentConfigId: context.parent.id,
      parentName: context.parent.name,
      parentHistoryId: context.parentRun.id,
      parentArtifactPath: context.parentRun.artifactPath!,
    };
    const entry = await createBackupHistoryEntry(copyId, {
      backupName: context.copy.name,
      configSnapshot: context.snapshot,
    });
    await updateBackupHistoryFailure(entry.id, errorMessage, {
      configId: context.copy.id,
      backupName: context.copy.name,
      logOutput: [buildLinkedCopyLogHeader(logInfo), errorMessage].join('\n\n'),
    });
  } catch (recordError) {
    console.error(
      `Linked copy "${copyId}" could not start and the skipped run could not be recorded:`,
      recordError
    );
  }
}

async function assertParentNotRunning(parent: BackupConfigWithEndpoints) {
  const running = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, parent.id),
      eq(backupHistory.status, 'running')
    ),
    columns: { id: true, status: true, startTime: true },
  });
  const active = findActiveRunningEntry(running);
  if (active) {
    throw new LinkedCopyStartError(
      `Waiting for "${parent.name}" to finish (run ${active.id}); try the copy after it completes`,
      409,
      'parent-running'
    );
  }
}

/**
 * A parent with a running copy must not start: the copy is still reading the
 * parent's destination tree. Called under the parent's start lock.
 */
export async function assertLinkedCopiesIdle(parentConfigId: string): Promise<void> {
  const copies = await db.query.backupConfigs.findMany({
    where: eq(backupConfigs.copyOfConfigId, parentConfigId),
    columns: { id: true },
  });
  if (copies.length === 0) return;

  const running = await db.query.backupHistory.findMany({
    where: and(
      inArray(
        backupHistory.configId,
        copies.map((copy) => copy.id)
      ),
      eq(backupHistory.status, 'running')
    ),
    columns: { id: true, status: true, startTime: true },
  });
  const active = findActiveRunningEntry(running);
  if (active) {
    throw new LinkedCopyRunningError(active.id);
  }
}

async function loadParentRun(
  parent: BackupConfigWithEndpoints,
  parentHistoryId?: string
) {
  if (parentHistoryId) {
    const run = await db.query.backupHistory.findFirst({
      where: and(
        eq(backupHistory.id, parentHistoryId),
        eq(backupHistory.configId, parent.id)
      ),
    });
    if (!run) {
      throw new LinkedCopyStartError(
        `Parent run "${parentHistoryId}" was not found for "${parent.name}"`,
        400
      );
    }
    if (run.status !== 'success' || !run.artifactPath || run.artifactRemoved) {
      throw new LinkedCopyStartError(
        `Parent run "${parentHistoryId}" has no artifact to copy (failed, removed by retention, or still running)`,
        400
      );
    }
    return run;
  }

  const run = await db.query.backupHistory.findFirst({
    where: and(
      eq(backupHistory.configId, parent.id),
      eq(backupHistory.status, 'success'),
      eq(backupHistory.artifactRemoved, false),
      isNotNull(backupHistory.artifactPath)
    ),
    orderBy: [desc(backupHistory.startTime)],
  });
  if (!run || !run.artifactPath) {
    throw new LinkedCopyStartError(
      `No successful run of "${parent.name}" with a stored artifact — run the parent backup first`,
      400
    );
  }
  return run;
}

/**
 * Run a copy end to end (used by the automatic trigger and startup
 * reconciliation; sequential). A copy that cannot reserve its history row
 * still gets a failed run recorded, so a 3-2-1 copy is never dropped silently.
 */
export async function runLinkedCopyNow(
  copyId: string,
  options: { parentHistoryId?: string } = {}
): Promise<string> {
  let prepared: PreparedLinkedCopy;
  try {
    prepared = await prepareLinkedCopyRun(copyId, options);
  } catch (error) {
    await recordLinkedCopyStartFailure(copyId, options, error);
    throw error;
  }
  await executeLinkedCopy(prepared.copy, prepared.historyId, prepared.parent);
  return prepared.historyId;
}

/**
 * Manual "Run now" on a copy: reserve the history row, start the copy in the
 * background and return its id (same shape as `startBackup`).
 */
export async function startLinkedCopyRun(copyId: string): Promise<string> {
  const prepared = await prepareLinkedCopyRun(copyId);
  executeLinkedCopy(prepared.copy, prepared.historyId, prepared.parent).catch(
    (error) => {
      console.error(`Linked copy "${prepared.copy.name}" failed:`, error);
    }
  );
  return prepared.historyId;
}
