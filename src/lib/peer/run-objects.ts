import { and, eq, inArray, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peerRunObjects } from '@/lib/db/schema';

/**
 * Delivery tracking for deduplicated Bro Space runs. Each pack, index and
 * manifest uploaded/staged for a history row gets one row here; the run counts
 * as delivered only when every row is ACKed.
 */
export async function recordPeerRunObject(options: {
  historyId: string;
  peerId: string;
  objectKey: string;
  acked: boolean;
}): Promise<void> {
  const now = new Date();
  await db
    .insert(peerRunObjects)
    .values({
      historyId: options.historyId,
      peerId: options.peerId,
      objectKey: options.objectKey,
      acked: options.acked,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [peerRunObjects.historyId, peerRunObjects.objectKey],
      set: {
        peerId: options.peerId,
        acked: options.acked,
        createdAt: now,
      },
    });
}

export async function listPeerRunObjects(historyId: string) {
  return db
    .select()
    .from(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
}

export async function getPeerRunObjectStats(
  historyId: string
): Promise<{ total: number; acked: number; unacked: number }> {
  const rows = await db
    .select({ acked: peerRunObjects.acked })
    .from(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
  const acked = rows.filter((row) => row.acked).length;
  return { total: rows.length, acked, unacked: rows.length - acked };
}

export async function countUnackedPeerRunObjects(historyId: string): Promise<number> {
  return (await getPeerRunObjectStats(historyId)).unacked;
}

/** Mark `(peer, objectKey)` acked; returns the history ids that tracked it. */
export async function markPeerRunObjectsAcked(
  peerId: string,
  objectKey: string
): Promise<string[]> {
  await db
    .update(peerRunObjects)
    .set({ acked: true })
    .where(
      and(
        eq(peerRunObjects.peerId, peerId),
        eq(peerRunObjects.objectKey, objectKey),
        eq(peerRunObjects.acked, false)
      )
    );
  const rows = await db
    .selectDistinct({ historyId: peerRunObjects.historyId })
    .from(peerRunObjects)
    .where(
      and(
        eq(peerRunObjects.peerId, peerId),
        eq(peerRunObjects.objectKey, objectKey)
      )
    );
  return rows.map((row) => row.historyId);
}

export async function deletePeerRunObjectsForHistory(historyId: string): Promise<void> {
  await db
    .delete(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
}

/** Drop one tracking row (repair uploads on direct transport are delivered at once). */
export async function deletePeerRunObject(
  historyId: string,
  objectKey: string
): Promise<void> {
  await db
    .delete(peerRunObjects)
    .where(
      and(
        eq(peerRunObjects.historyId, historyId),
        eq(peerRunObjects.objectKey, objectKey)
      )
    );
}

export async function deletePeerRunObjectsForPeer(peerId: string): Promise<void> {
  await db.delete(peerRunObjects).where(eq(peerRunObjects.peerId, peerId));
}

export async function listPeerRunObjectKeysByHistory(
  historyIds: string[]
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();
  if (historyIds.length === 0) return result;
  const rows = await db
    .select({
      historyId: peerRunObjects.historyId,
      objectKey: peerRunObjects.objectKey,
    })
    .from(peerRunObjects)
    .where(inArray(peerRunObjects.historyId, historyIds));
  for (const row of rows) {
    const keys = result.get(row.historyId);
    if (keys) keys.push(row.objectKey);
    else result.set(row.historyId, [row.objectKey]);
  }
  return result;
}

export async function hasOtherPeerRunObjectReference(options: {
  historyId: string;
  peerId: string;
  objectKey: string;
}): Promise<boolean> {
  const rows = await db
    .select({ historyId: peerRunObjects.historyId })
    .from(peerRunObjects)
    .where(
      and(
        eq(peerRunObjects.peerId, options.peerId),
        eq(peerRunObjects.objectKey, options.objectKey),
        ne(peerRunObjects.historyId, options.historyId)
      )
    )
    .limit(1);
  return rows.length > 0;
}
