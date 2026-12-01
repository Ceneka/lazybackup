import {
  authenticatePeerBearer,
  rotationHintFor,
  touchPeerSeen,
} from '@/lib/peer/pairing';
import { isInventoryPending } from '@/lib/peer/inventory';
import { listOpenRecallsForPeer } from '@/lib/peer/recall';
import { PEER_RECALL_CHUNK_MAX_BYTES } from '@/lib/peer/recall-chunk';
import { listPendingDeletesForWork } from '@/lib/peer/retention';
import { listStagedObjects, stagingUsedBytes } from '@/lib/peer/staging';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/peers/agent/work — staged pulls + open recalls + retention deletes for the calling peer.
 */
export async function GET(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  await touchPeerSeen(peer.id);

  const [pulls, recalls, deletes, stagedBytes] = await Promise.all([
    listStagedObjects(peer.id),
    listOpenRecallsForPeer(peer.id),
    listPendingDeletesForWork(peer.id),
    stagingUsedBytes(peer.id),
  ]);

  const deleteKeys = new Set(deletes.map((d) => d.key));
  const advertisedPulls = pulls.filter((p) => !deleteKeys.has(p.key));

  return NextResponse.json({
    peerId: peer.id,
    quotaBytes: peer.quotaBytes,
    usedBytes: peer.usedBytes,
    stagedBytes,
    pulls: advertisedPulls.map((p) => ({ key: p.key, size: p.size, mtime: p.mtime })),
    recalls,
    deletes,
    /** Clients should upload recalls in chunks no larger than this. */
    recallChunkMaxBytes: PEER_RECALL_CHUNK_MAX_BYTES,
    /** Host asked for our object inventory: POST /api/peers/agent/inventory. */
    inventory: isInventoryPending(peer.inventoryRequestedAt, peer.inventoryReportedAt),
    serverTime: new Date().toISOString(),
    ...rotationHintFor(auth),
  });
}
