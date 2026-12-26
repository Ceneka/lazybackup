import {
  CappedJsonError,
  PEER_INVENTORY_JSON_LIMIT,
  readCappedRequestJson,
} from '@/lib/net/capped-json';
import { touchPeerSeen, verifyPeerBearer } from '@/lib/peer/pairing';
import { replacePeerInventory } from '@/lib/peer/inventory';
import { peerAgentInventorySchema } from '@/lib/peer/schemas';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';


/**
 * POST /api/peers/agent/inventory — the friend reports every object it holds for
 * us (answer to `inventory: true` on work). Replaces the previous report.
 */
export async function POST(request: NextRequest) {
  const peer = await verifyPeerBearer(request.headers.get('authorization'));
  if (!peer) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  await touchPeerSeen(peer.id);

  try {
    const body = peerAgentInventorySchema.parse(
      await readCappedRequestJson(request, PEER_INVENTORY_JSON_LIMIT)
    );
    await replacePeerInventory(peer.id, body.objects);
    return NextResponse.json({ ok: true, count: body.objects.length });
  } catch (error) {
    if (error instanceof CappedJsonError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    console.error('Peer inventory report failed:', error);
    return NextResponse.json({ error: 'Inventory report failed' }, { status: 500 });
  }
}
