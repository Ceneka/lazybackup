import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peerInventory, peers } from '@/lib/db/schema';
import { listPeerObjects as listDirectPeerObjects } from './client';
import { withPeerLock } from './peer-lock';
import { readStoredStateUnverifiedSince, reconcileStoredStateUnlocked } from './stored-state';

export type InventoryObject = { key: string; size: number; mtime: number };

const INSERT_CHUNK = 500;

/** Pending = asked for, and the friend has not reported since the ask. */
export function isInventoryPending(
  requestedAt: Date | number | null | undefined,
  reportedAt: Date | number | null | undefined
): boolean {
  if (!requestedAt) return false;
  const req = toMs(requestedAt);
  if (!reportedAt) return true;
  return toMs(reportedAt) < req;
}

function toMs(value: Date | number): number {
  return value instanceof Date ? value.getTime() : value;
}

function parseMtimeMs(value: string | number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

export async function peerExists(peerId: string): Promise<boolean> {
  const row = await db.query.peers.findFirst({
    where: eq(peers.id, peerId),
    columns: { id: true },
  });
  return !!row;
}

/**
 * Ask the friend for its object inventory. Mailbox peers pick the request up on
 * their next work poll. Direct peers are listed right away over the store API.
 */
export async function requestPeerInventory(peerId: string): Promise<void> {
  const peer = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!peer) throw new Error('Peer not found');

  const now = new Date();
  await db
    .update(peers)
    .set({ inventoryRequestedAt: now, updatedAt: now })
    .where(eq(peers.id, peerId));

  if (peer.transport === 'direct') {
    const remote = await listDirectPeerObjects(peer);
    await replacePeerInventory(
      peerId,
      remote.map((o) => ({ key: o.key, size: o.size, mtime: parseMtimeMs(o.mtime) }))
    );
  }
}

/** Replace everything we know about what this peer holds for us. */
export async function replacePeerInventory(
  peerId: string,
  objects: InventoryObject[]
): Promise<void> {
  const reportedAt = Date.now();
  // Last write wins for duplicate keys so the unique index never trips.
  const byKey = new Map<string, InventoryObject>();
  for (const o of objects) byKey.set(o.key, o);
  const rows = [...byKey.values()].map((o) => ({
    peerId,
    objectKey: o.key,
    sizeBytes: o.size,
    mtime: o.mtime,
    reportedAt,
  }));

  const since = await readStoredStateUnverifiedSince(peerId);
  if (since !== null) {
    // Same lock as staging and ACKs, so every object is either still staged or in
    // the list. A failure leaves the request open and the friend reports again.
    await withPeerLock(peerId, () =>
      reconcileStoredStateUnlocked({ peerId, since, present: new Set(byKey.keys()) })
    );
  }

  await db.transaction(async (tx) => {
    if (since !== null) {
      await tx
        .update(peers)
        .set({ storedStateUnverifiedSince: null })
        .where(
          and(eq(peers.id, peerId), eq(peers.storedStateUnverifiedSince, new Date(since)))
        );
    }
    await tx.delete(peerInventory).where(eq(peerInventory.peerId, peerId));
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx.insert(peerInventory).values(rows.slice(i, i + INSERT_CHUNK));
    }
    await tx
      .update(peers)
      .set({ inventoryReportedAt: new Date(reportedAt) })
      .where(eq(peers.id, peerId));
  });
}

export async function getPeerInventory(peerId: string): Promise<{
  requestedAt: number | null;
  reportedAt: number | null;
  pending: boolean;
  objects: InventoryObject[];
}> {
  const peer = await db.query.peers.findFirst({
    where: eq(peers.id, peerId),
    columns: { inventoryRequestedAt: true, inventoryReportedAt: true },
  });
  const requestedAt = peer?.inventoryRequestedAt?.getTime() ?? null;
  const reportedAt = peer?.inventoryReportedAt?.getTime() ?? null;
  const rows = await db
    .select({
      key: peerInventory.objectKey,
      size: peerInventory.sizeBytes,
      mtime: peerInventory.mtime,
    })
    .from(peerInventory)
    .where(eq(peerInventory.peerId, peerId))
    .orderBy(peerInventory.objectKey);

  return {
    requestedAt,
    reportedAt,
    pending: isInventoryPending(requestedAt, reportedAt),
    objects: rows,
  };
}
