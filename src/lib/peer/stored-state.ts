/**
 * What the friend still holds after the pairing was interrupted.
 *
 * LazyBro deletes our backups when it disconnects, and a friend who pairs again
 * may have a new or empty disk. History and the sender catalog know nothing about
 * that, so every disconnect and re-pair marks the peer: from then on nothing
 * stored earlier is reused until the friend's own object list confirmed it.
 * Friends too old to send the list simply get a fresh copy.
 */
import { and, eq, like, lt } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory, peers } from '@/lib/db/schema';
import { deleteCatalogIndex, listCatalogIndexes } from './dedup-catalog';
import { withPeerLock } from './peer-lock';
import { chunkStoreOfManifestKey, packObjectKeys, readRunPacks } from './run-packs';
import { listStagedObjects } from './staging';

export const ARTIFACT_LOST_ON_DISCONNECT =
  'Your friend no longer has this version: it was deleted when they disconnected or before you paired again. The next backup uploads everything again.';

/** Columns to set on every disconnect and on every re-pair of an existing row. */
export function unverifiedStoredState(now: Date = new Date()): {
  storedStateUnverifiedSince: Date;
  inventoryRequestedAt: Date;
} {
  return { storedStateUnverifiedSince: now, inventoryRequestedAt: now };
}

export async function readStoredStateUnverifiedSince(peerId: string): Promise<number | null> {
  const row = await db.query.peers.findFirst({
    where: eq(peers.id, peerId),
    columns: { storedStateUnverifiedSince: true },
  });
  return row?.storedStateUnverifiedSince?.getTime() ?? null;
}

export type StoredStateResult = { removedRuns: number; droppedIndexes: number };

/**
 * Bring history and the sender catalog in line with the friend's object list.
 * Only things from before `since` are judged; a copy still staged here counts as
 * present, because the friend is about to pull it. Caller must hold the peer lock.
 */
export async function reconcileStoredStateUnlocked(options: {
  peerId: string;
  since: number;
  present: ReadonlySet<string>;
}): Promise<StoredStateResult> {
  const { peerId, since, present } = options;
  const result: StoredStateResult = { removedRuns: 0, droppedIndexes: 0 };
  const staged = new Set((await listStagedObjects(peerId)).map((object) => object.key));
  const has = (key: string) => present.has(key) || staged.has(key);

  const prefix = `peer://${peerId}/`;
  const rows = await db
    .select({ artifactPath: backupHistory.artifactPath })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.status, 'success'),
        eq(backupHistory.artifactRemoved, false),
        like(backupHistory.artifactPath, `${prefix}%`),
        lt(backupHistory.startTime, new Date(since))
      )
    );
  const { enqueueMailboxDeletesUnlocked, markPeerArtifactRemoved } = await import('./retention');
  const stores = new Map<string, string>();
  const seen = new Set<string>();
  for (const { artifactPath } of rows) {
    if (!artifactPath?.startsWith(prefix) || seen.has(artifactPath)) continue;
    seen.add(artifactPath);
    const key = artifactPath.slice(prefix.length);
    const store = chunkStoreOfManifestKey(key);
    let complete = has(key);
    if (store) {
      stores.set(store.base, store.storePrefix);
      // Without a catalog copy the friend's manifest is the only source; its
      // packs are checked when someone restores or verifies.
      const packs = complete ? await readRunPacks(peerId, key).catch(() => null) : null;
      if (packs?.some((pack) => !has(pack.packKey))) complete = false;
    }
    if (complete) continue;
    // Part of it may still be there or staged: free that too.
    if (has(key)) await enqueueMailboxDeletesUnlocked(peerId, [key]);
    await markPeerArtifactRemoved(peerId, key, ARTIFACT_LOST_ON_DISCONNECT);
    result.removedRuns += 1;
  }

  for (const [base, storePrefix] of stores) {
    for (const index of await listCatalogIndexes(peerId, base)) {
      // Written after the interruption: that pack was staged by a new run.
      if (index.mtimeMs >= since) continue;
      const packId = index.name.replace(/\.idx(?:\.age)?$/, '');
      if (has(packObjectKeys(storePrefix, packId).packKey)) continue;
      await deleteCatalogIndex(peerId, base, index.name);
      result.droppedIndexes += 1;
    }
  }

  // A restore that waits for a lost object would wait until the recall expires.
  const { expireRecallsForObject, listOpenRecallsForPeer } = await import('./recall');
  for (const recall of await listOpenRecallsForPeer(peerId)) {
    if (!has(recall.objectKey)) await expireRecallsForObject(peerId, recall.objectKey);
  }
  return result;
}

/** A LazyBro that says goodbye deletes everything it holds for us in the same step. */
export async function reconcileAfterClientDisconnect(peerId: string): Promise<void> {
  const since = await readStoredStateUnverifiedSince(peerId);
  if (since === null) return;
  await withPeerLock(peerId, () =>
    // +1 s: history start times are stored in whole seconds.
    reconcileStoredStateUnlocked({ peerId, since: since + 1000, present: new Set() })
  );
}
