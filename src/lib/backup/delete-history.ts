import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

export class HistoryNotFoundError extends Error {
  readonly status = 404;

  constructor(id?: string) {
    super(id ? `History entry not found: ${id}` : 'Backup history entry not found');
    this.name = 'HistoryNotFoundError';
  }
}

/**
 * Delete one backup history row with the REST route's side effects: queue the
 * Bro peer delete first, drop the archive-index cache and mark the destination
 * storage summary dirty.
 */
export async function deleteHistoryEntry(id: string) {
  const existing = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
    columns: {
      id: true,
      configId: true,
      artifactPath: true,
      artifactRemoved: true,
      status: true,
      versionPath: true,
      configSnapshot: true,
    },
  });
  if (existing) {
    try {
      const { enqueuePeerDeleteForHistory } = await import('@/lib/peer/retention');
      await enqueuePeerDeleteForHistory(existing);
    } catch (peerError) {
      console.warn('Failed to queue peer delete for history entry:', peerError);
    }
  }

  const deletedHistoryEntry = await db
    .delete(backupHistory)
    .where(eq(backupHistory.id, id))
    .returning();

  if (deletedHistoryEntry.length === 0) {
    throw new HistoryNotFoundError(id);
  }

  if (existing?.status === 'failed' && existing.versionPath) {
    // Without its row, retention would take the incomplete folder for a good
    // old version. Remove it in the background: the host may be slow or down.
    void import('./leftover-version')
      .then(({ removeLeftoverVersion }) => removeLeftoverVersion(existing))
      .catch((error) =>
        console.warn(`Failed to remove the incomplete version of run ${id}:`, error)
      );
  }

  const deletedConfigId =
    existing?.configId ?? deletedHistoryEntry[0]?.configId ?? null;
  try {
    const { cancelArchiveIndexJob } = await import('@/lib/backup/file-browser');
    const { removeArchiveIndex } = await import('@/lib/backup/archive-index');
    cancelArchiveIndexJob(id);
    await removeArchiveIndex(id);
  } catch (indexError) {
    console.warn('Failed to remove archive index cache:', indexError);
  }
  if (deletedConfigId) {
    try {
      const { markBackupDestinationSummaryDirty } = await import(
        '@/lib/backup/storage-stats'
      );
      markBackupDestinationSummaryDirty(deletedConfigId);
    } catch (dirtyError) {
      console.warn('Failed to mark destination summary dirty:', dirtyError);
    }
  }

  return {
    id,
    configId: deletedConfigId,
    message: 'Backup history entry deleted successfully',
  };
}
