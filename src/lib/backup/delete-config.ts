import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { db } from '@/lib/db';
import { stopBackup } from '@/lib/scheduler';
import { eq, inArray } from 'drizzle-orm';
import { BackupConfigNotFoundError } from './config-errors';
import { removeDedupCatalog } from '@/lib/dedup/catalog';
import { removeDedupIndexCache } from '@/lib/dedup/index-cache';
import { recordChunkGcOutcome } from './chunk-gc-skips';

/**
 * Delete a backup config (and its linked copies) with the REST route's side
 * effects: stop schedules, queue Bro deletes before the rows go away, drop
 * archive indexes/caches and mark storage summaries dirty.
 */
export async function deleteBackupConfig(id: string) {
  const existing = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
  });
  if (!existing) throw new BackupConfigNotFoundError(id);

  stopBackup(id);

  const copies = await db.query.backupConfigs.findMany({
    where: eq(backupConfigs.copyOfConfigId, id),
    columns: { id: true },
  });
  const historyIdsBeforeDelete = await db
    .select({ id: backupHistory.id })
    .from(backupHistory)
    .where(inArray(backupHistory.configId, [id, ...copies.map((copy) => copy.id)]));

  for (const copy of copies) {
    stopBackup(copy.id);
    try {
      const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention');
      await enqueuePeerDeletesForConfig(copy.id);
    } catch (peerError) {
      console.warn('Failed to queue peer deletes for linked copy:', peerError);
    }
  }
  if (copies.length > 0) {
    await db.delete(backupConfigs).where(eq(backupConfigs.copyOfConfigId, id));
  }

  try {
    const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention');
    await enqueuePeerDeletesForConfig(id);
  } catch (peerError) {
    console.warn('Failed to queue peer deletes for backup config:', peerError);
  }

  await db.delete(backupConfigs).where(eq(backupConfigs.id, id));

  try {
    const { cancelArchiveIndexJob } = await import('@/lib/backup/file-browser');
    const { removeArchiveIndex } = await import('@/lib/backup/archive-index');
    for (const row of historyIdsBeforeDelete) {
      cancelArchiveIndexJob(row.id);
      await removeArchiveIndex(row.id);
    }
  } catch (indexError) {
    console.warn('Failed to remove archive index cache:', indexError);
  }

  for (const configId of [id, ...copies.map((copy) => copy.id)]) {
    await recordChunkGcOutcome(configId, null);
  }

  try {
    await removeDedupCatalog(id);
    for (const copy of copies) await removeDedupCatalog(copy.id);
  } catch (catalogError) {
    console.warn('Failed to remove dedup source catalog:', catalogError);
  }

  try {
    await removeDedupIndexCache(id);
    for (const copy of copies) await removeDedupIndexCache(copy.id);
  } catch (cacheError) {
    console.warn('Failed to remove dedup index cache:', cacheError);
  }

  try {
    const { markBackupDestinationSummaryDirty } = await import(
      '@/lib/backup/storage-stats'
    );
    markBackupDestinationSummaryDirty(id);
    for (const copy of copies) markBackupDestinationSummaryDirty(copy.id);
  } catch (dirtyError) {
    console.warn('Failed to mark destination summary dirty:', dirtyError);
  }

  return { id, name: existing.name, copiesDeleted: copies.length };
}
