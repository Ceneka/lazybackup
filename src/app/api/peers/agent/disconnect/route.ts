import { markRemoteDisconnected, verifyPeerBearer } from '@/lib/peer/pairing';
import { NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/peers/agent/disconnect — the friend's app is disconnecting (it has
 * already deleted or is deleting its copies). We mark the friend revoked and
 * remember when. No body; a bearer token is the only proof of identity.
 */
export async function POST(request: NextRequest) {
  const peer = await verifyPeerBearer(request.headers.get('authorization'));
  if (!peer) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }

  await markRemoteDisconnected(peer.id);

  return NextResponse.json({
    ok: true,
    peerId: peer.id,
    serverTime: new Date().toISOString(),
  });
}
