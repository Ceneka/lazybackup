import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { and, eq, inArray, or } from 'drizzle-orm';
import { removeArchiveIndex } from './archive-index';
import { parseRestoreSnapshot } from './restore-snapshot';
import {
  destinationIdentityOf,
  snapshotMatchesDestination,
  type DestinationRef,
} from './version-folders';

async function removeArchiveIndexesBestEffort(historyIds: readonly string[]): Promise<void> {
  if (historyIds.length === 0) return;
  const { cancelArchiveIndexJob } = await import('./file-browser').catch(() => ({
    cancelArchiveIndexJob: (_historyId: string) => {},
  }));
  for (const id of historyIds) {
    cancelArchiveIndexJob(id);
    await removeArchiveIndex(id).catch(() => false);
  }
}

/** Why a history row's artifact no longer exists at the destination. */
export const ARTIFACT_REMOVED_BY_VERSION_RETENTION = 'removed by version retention';
export const ARTIFACT_REMOVED_BY_SMART_RETENTION = 'removed by smart retention';
/** The provider deleted only some objects: what is left is not a full backup. */
export const ARTIFACT_PARTLY_REMOVED = 'only partly deleted by retention, no longer complete';
export const ARTIFACT_REMOVED_BY_FILE_RETENTION = 'removed by file retention';
/**
 * A non-versioned destination reused the same artifact name/path for a newer
 * run. The older row's bytes are gone even though the path still exists.
 */
export const ARTIFACT_REMOVED_BY_NEWER_RUN = 'Replaced by a newer run';

/** True when `artifactPath` is exactly `deletedPath` or lives inside it. */
export function artifactPathMatchesDeletedPath(
  artifactPath: string,
  deletedPath: string
): boolean {
  const artifact = artifactPath.replace(/\/+$/, '');
  const deleted = deletedPath.replace(/\/+$/, '');
  if (!artifact || !deleted) return false;
  return artifact === deleted || artifact.startsWith(`${deleted}/`);
}

/** History row ids whose artifact was (or is inside) one of the deleted paths. */
export function selectHistoryIdsRemovedByPaths(
  rows: ReadonlyArray<{ id: string; artifactPath?: string | null }>,
  deletedPaths: readonly string[]
): string[] {
  const paths = deletedPaths.map((path) => path.trim()).filter(Boolean);
  if (paths.length === 0) return [];
  return rows
    .filter(
      (row) =>
        row.artifactPath &&
        paths.some((deleted) => artifactPathMatchesDeletedPath(row.artifactPath!, deleted))
    )
    .map((row) => row.id);
}

/**
 * Flag older history rows of the same config that point at the artifact this
 * run just wrote: non-versioned destinations reuse a fixed path/key, so those
 * rows would restore the new bytes. Call after the success row is persisted,
 * and never when the new run reused the existing upload (unchanged-skip: the
 * old row still describes the same bytes). Paths carry no server or S3 profile,
 * so a run on another endpoint keeps its artifact even when the path is equal.
 */
export async function markSupersededArtifacts(options: {
  configId: string;
  artifactPath: string;
  currentHistoryId: string;
}): Promise<number> {
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, options.configId),
      eq(backupHistory.artifactPath, options.artifactPath),
      or(eq(backupHistory.artifactRemoved, false), eq(backupHistory.id, options.currentHistoryId))
    ),
    columns: { id: true, configSnapshot: true },
  });
  const current = parseRestoreSnapshot(
    rows.find((row) => row.id === options.currentHistoryId)?.configSnapshot
  );
  const identity = current ? destinationIdentityOf(current) : null;
  const ids = rows
    .filter((row) => row.id !== options.currentHistoryId)
    .filter(
      (row) =>
        identity === null ||
        snapshotMatchesDestination(parseRestoreSnapshot(row.configSnapshot), identity)
    )
    .map((row) => row.id);
  if (ids.length === 0) return 0;

  const updated = await db
    .update(backupHistory)
    .set({
      artifactRemoved: true,
      artifactRemovedReason: ARTIFACT_REMOVED_BY_NEWER_RUN,
      mailboxPending: false,
    })
    .where(inArray(backupHistory.id, ids))
    .returning({ id: backupHistory.id });
  await removeArchiveIndexesBestEffort(updated.map((row) => row.id));
  return updated.length;
}

/**
 * Flag history rows whose artifact retention just deleted so restore/download
 * reports "removed by retention" instead of "artifact not found".
 * Retention is best-effort: failures are logged, never thrown.
 */
export async function markArtifactsRemoved(
  configId: string,
  deletedPaths: readonly string[],
  reason: string,
  /** Endpoint the paths were deleted on; runs that landed elsewhere are kept. */
  destination?: DestinationRef
): Promise<number> {
  if (deletedPaths.length === 0) return 0;
  try {
    const rows = await db.query.backupHistory.findMany({
      where: eq(backupHistory.configId, configId),
      columns: { id: true, artifactPath: true, configSnapshot: true },
    });
    const identity = destination ? destinationIdentityOf(destination) : null;
    const ids = selectHistoryIdsRemovedByPaths(
      identity === null
        ? rows
        : rows.filter((row) =>
            snapshotMatchesDestination(parseRestoreSnapshot(row.configSnapshot), identity)
          ),
      deletedPaths
    );
    if (ids.length === 0) return 0;

    await db
      .update(backupHistory)
      .set({ artifactRemoved: true, artifactRemovedReason: reason })
      .where(inArray(backupHistory.id, ids));
    await removeArchiveIndexesBestEffort(ids);
    return ids.length;
  } catch (error) {
    console.warn(`Failed to mark artifacts removed by retention: ${error}`);
    return 0;
  }
}
