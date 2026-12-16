/**
 * Sender-side cleanup when a deduplicated Bro Space manifest key is removed
 * (retention, history/config delete, or a delete ACK): drop its catalog copy
 * and the run's delivery-tracking rows. Packs/indexes are handled by chunk GC.
 */
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { isChunkManifestName } from '@/lib/dedup';
import {
  deleteCatalogManifest,
  findCatalogManifestForObjectKey,
  pruneEmptyCatalogDirs,
} from './dedup-catalog';
import { deletePeerRunObjectsForHistory } from './run-objects';

export function isDedupManifestObjectKey(objectKey: string): boolean {
  const base = objectKey.split('/').pop() || '';
  return isChunkManifestName(base);
}

export async function cleanupPeerDedupManifestState(
  peerId: string,
  objectKey: string
): Promise<{ droppedCatalog: boolean; droppedRuns: number }> {
  if (!isDedupManifestObjectKey(objectKey)) {
    return { droppedCatalog: false, droppedRuns: 0 };
  }
  let droppedCatalog = false;
  try {
    const found = await findCatalogManifestForObjectKey(peerId, objectKey);
    if (found) {
      await deleteCatalogManifest(peerId, found.base, found.relPath);
      await pruneEmptyCatalogDirs(peerId, found.base).catch(() => {});
      droppedCatalog = true;
    }
  } catch (error) {
    console.warn(
      `[peer-dedup-cleanup] catalog cleanup failed for ${objectKey}:`,
      error instanceof Error ? error.message : error
    );
  }

  let droppedRuns = 0;
  try {
    const artifactPath = `peer://${peerId}/${objectKey}`;
    const rows = await db.query.backupHistory.findMany({
      where: eq(backupHistory.artifactPath, artifactPath),
      columns: { id: true },
    });
    for (const row of rows) {
      await deletePeerRunObjectsForHistory(row.id);
      droppedRuns += 1;
    }
  } catch (error) {
    console.warn(
      `[peer-dedup-cleanup] run-object cleanup failed for ${objectKey}:`,
      error instanceof Error ? error.message : error
    );
  }
  return { droppedCatalog, droppedRuns };
}
