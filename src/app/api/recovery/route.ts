import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isSessionAuthorized } from '@/lib/auth';
import { requestPeerInventory } from '@/lib/peer/inventory';
import { CappedJsonError, PEER_PAIR_JSON_LIMIT, readCappedRequestJson } from '@/lib/net/capped-json';
import { importRecoveryKit } from '@/lib/recovery/import-kit';
import { RecoveryError } from '@/lib/recovery/errors';
import { startRecoveryFetch } from '@/lib/recovery/fetch';
import {
  buildRecoveryState,
  requireRecoveryPeer,
  stageInstanceRestore,
} from '@/lib/recovery/service';

const postSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('importKit'), kit: z.string().min(1).max(20_000) }),
  z.object({ action: z.literal('requestInventory') }),
  z.object({ action: z.literal('fetch'), objectKey: z.string().min(1).max(2048) }),
  z.object({ action: z.literal('stage'), passphrase: z.string().min(1).max(1024) }),
]);

const NO_STORE = { 'Cache-Control': 'no-store' };

async function requireSession(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'));
  if (!ok) {
    return NextResponse.json({ error: 'Session required for recovery' }, { status: 401, headers: NO_STORE });
  }
  return null;
}

function errorResponse(error: unknown) {
  if (error instanceof RecoveryError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof CappedJsonError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof z.ZodError) {
    return NextResponse.json({ error: 'Validation error', details: error.issues }, { status: 400, headers: NO_STORE });
  }
  const message = error instanceof Error ? error.message : 'Recovery failed';
  // Peer/recall errors carry user-facing text; anything else is logged, not echoed.
  console.error('Recovery request failed:', error);
  return NextResponse.json({ error: message }, { status: 400, headers: NO_STORE });
}

/** GET /api/recovery — state of a rebuild from a friend's copy. */
export async function GET(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    return NextResponse.json(await buildRecoveryState(), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

/** POST /api/recovery — importKit | requestInventory | fetch | stage. */
export async function POST(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const body = postSchema.parse(await readCappedRequestJson(request, PEER_PAIR_JSON_LIMIT));

    if (body.action === 'importKit') {
      const imported = await importRecoveryKit(body.kit);
      return NextResponse.json({ imported }, { headers: NO_STORE });
    }

    if (body.action === 'requestInventory') {
      const peer = await requireRecoveryPeer();
      await requestPeerInventory(peer.id);
      return NextResponse.json({ requested: true }, { headers: NO_STORE });
    }

    if (body.action === 'fetch') {
      const peer = await requireRecoveryPeer();
      const job = await startRecoveryFetch({ peerId: peer.id, objectKey: body.objectKey });
      return NextResponse.json({ job }, { headers: NO_STORE });
    }

    const marker = await stageInstanceRestore(body.passphrase);
    return NextResponse.json({ staged: marker }, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}
