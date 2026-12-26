import {
  authenticatePeerBearer,
  rotationHintFor,
  touchPeerSeen,
} from '@/lib/peer/pairing';
import { isInventoryPending } from '@/lib/peer/inventory';
import { listOpenRecallsForPeer } from '@/lib/peer/recall';
import { PEER_RECALL_CHUNK_MAX_BYTES } from '@/lib/peer/recall-chunk';
import { listPendingPeerChecksForWork } from '@/lib/peer/checks';
import { listPendingDeletesForWork } from '@/lib/peer/retention';
import { effectiveStoreLimitBytes } from '@/lib/peer/store-policy';
import { listStagedObjects, stagingUsedBytes } from '@/lib/peer/staging';
import {
  pageWorkList,
  WORK_DELETES_MAX,
  WORK_PULLS_MAX,
  WORK_RECALLS_MAX,
} from '@/lib/peer/work-page';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/peers/agent/work — staged pulls + open recalls + retention deletes for the calling peer.
 * Every list is one bounded page (see `work-page.ts`); later polls bring the rest.
 */
export async function GET(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  await touchPeerSeen(peer.id);

  const [pulls, recalls, deletes, stagedBytes, checks] = await Promise.all([
    listStagedObjects(peer.id),
    listOpenRecallsForPeer(peer.id),
    listPendingDeletesForWork(peer.id),
    stagingUsedBytes(peer.id),
    listPendingPeerChecksForWork(peer.id),
  ]);

  const deleteKeys = new Set(deletes.map((d) => d.key));
  const advertisedPulls = pageWorkList({
    peerId: peer.id,
    list: 'pulls',
    items: pulls
      .filter((p) => !deleteKeys.has(p.key))
      .sort((a, b) => a.mtime.localeCompare(b.mtime))
      .map((p) => ({ key: p.key, size: p.size, mtime: p.mtime })),
    idOf: (p) => p.key,
    maxItems: WORK_PULLS_MAX,
  });
  const advertisedDeletes = pageWorkList({
    peerId: peer.id,
    list: 'deletes',
    items: deletes,
    idOf: (d) => d.key,
    maxItems: WORK_DELETES_MAX,
  });
  const advertisedRecalls = pageWorkList({
    peerId: peer.id,
    list: 'recalls',
    items: recalls,
    idOf: (r) => r.id,
    maxItems: WORK_RECALLS_MAX,
  });

  return NextResponse.json({
    peerId: peer.id,
    quotaBytes: peer.quotaBytes,
    usedBytes: peer.usedBytes,
    stagedBytes,
    /** Owner-facing store limit (agreed quota, lowered by the owner cap) and pause switch. */
    storeLimitBytes: effectiveStoreLimitBytes(peer.quotaBytes, peer.storeLimitBytes),
    acceptBackups: peer.acceptBackups !== false,
    /** Bytes this host currently stores for the peer (its usedBytes). */
    storedBytes: peer.usedBytes,
    pulls: advertisedPulls,
    recalls: advertisedRecalls,
    deletes: advertisedDeletes,
    /** On-disk checks the friend should answer via POST /api/peers/agent/check (max 500, oldest first). */
    checks,
    /** Clients should upload recalls in chunks no larger than this. */
    recallChunkMaxBytes: PEER_RECALL_CHUNK_MAX_BYTES,
    /** Host asked for our object inventory: POST /api/peers/agent/inventory. */
    inventory: isInventoryPending(peer.inventoryRequestedAt, peer.inventoryReportedAt),
    serverTime: new Date().toISOString(),
    ...rotationHintFor(auth),
  });
}
