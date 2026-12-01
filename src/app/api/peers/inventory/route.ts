import { isSessionAuthorized } from '@/lib/auth';
import { getPeerInventory, peerExists } from '@/lib/peer/inventory';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/peers/inventory?peerId=… — what the friend last reported holding for us.
 * Session only (middleware gates it; the check here keeps the route self-contained).
 */
export async function GET(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'));
  if (!ok) {
    return NextResponse.json(
      { error: 'Session required to manage Bro Space' },
      { status: 401 }
    );
  }

  const peerId = request.nextUrl.searchParams.get('peerId');
  if (!peerId) {
    return NextResponse.json({ error: 'peerId is required' }, { status: 400 });
  }
  if (!(await peerExists(peerId))) {
    return NextResponse.json({ error: 'Peer not found' }, { status: 404 });
  }
  return NextResponse.json(await getPeerInventory(peerId));
}
