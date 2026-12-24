import {
  CappedJsonError,
  PEER_STATUS_JSON_LIMIT,
  readCappedRequestJson,
} from '@/lib/net/capped-json';
import {
  authenticatePeerBearer,
  rotationHintFor,
  touchPeerSeen,
} from '@/lib/peer/pairing';
import { peerAgentPingSchema } from '@/lib/peer/schemas';
import { recordPeerReport } from '@/lib/peer/reports';
import { effectiveStoreLimitBytes } from '@/lib/peer/store-policy';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * GET /api/peers/agent/ping — soft presence + clock.
 * POST /api/peers/agent/ping — same auth + a small status report (C3):
 * `{usedBytes, quotaBytes, pendingPulls, pendingRecalls, lastSyncAt, lastError, appVersion}`.
 * Old clients that only GET keep working.
 */


export async function GET(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  await touchPeerSeen(peer.id);

  return NextResponse.json({
    ok: true,
    peerId: peer.id,
    serverTime: new Date().toISOString(),
    ...storeStatusFor(peer),
    ...rotationHintFor(auth),
  });
}

/** Store cap, pause switch and bytes held here, so the friend's app can show them. */
function storeStatusFor(peer: { quotaBytes: number; storeLimitBytes?: number | null; acceptBackups?: boolean; usedBytes: number }) {
  return {
    storeLimitBytes: effectiveStoreLimitBytes(peer.quotaBytes, peer.storeLimitBytes),
    acceptBackups: peer.acceptBackups !== false,
    storedBytes: peer.usedBytes,
  };
}

export async function POST(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  try {
    const parsed = peerAgentPingSchema.parse(
      await readCappedRequestJson(request, PEER_STATUS_JSON_LIMIT)
    );
    await recordPeerReport(peer.id, {
      usedBytes: parsed.usedBytes,
      quotaBytes: parsed.quotaBytes,
      pendingPulls: parsed.pendingPulls,
      pendingRecalls: parsed.pendingRecalls,
      lastSyncAt: parsed.lastSyncAt ? new Date(parsed.lastSyncAt) : undefined,
      lastError: parsed.lastError,
      appVersion: parsed.appVersion,
      features: parsed.features ?? null,
    });
    return NextResponse.json({
      ok: true,
      peerId: peer.id,
      serverTime: new Date().toISOString(),
      ...storeStatusFor(peer),
      ...rotationHintFor(auth),
    });
  } catch (error) {
    if (error instanceof CappedJsonError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Ping failed' },
      { status: 400 }
    );
  }
}
