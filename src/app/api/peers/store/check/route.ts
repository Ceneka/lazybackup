import { CappedJsonError, readCappedRequestJson } from '@/lib/net/capped-json';
import { checkPeerObjectsOnDisk } from '@/lib/peer/object-check';
import { authenticatePeerBearer, touchPeerSeen } from '@/lib/peer/pairing';
import { assertSafePeerObjectKey } from '@/lib/peer/storage';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * POST /api/peers/store/check — direct-transport on-disk object check.
 * Auth: Bearer lbpeer_… (the calling peer's own namespace only).
 *
 * Body `{ keys: string[], hash?: boolean }` (1–100 keys). Synchronous; reads
 * from disk without taking the per-peer write lock and returns
 * `{ results: [{ key, exists, size?, sha256?, error? }] }`.
 */
export const revalidate = 0;

const STORE_CHECK_MAX_KEYS = 100;
const STORE_CHECK_BODY_LIMIT = 256 * 1024;

const checkSchema = z.object({
  keys: z.array(z.string().min(1).max(1024)).min(1).max(STORE_CHECK_MAX_KEYS),
  hash: z.boolean().optional(),
});

export async function POST(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  try {
    const body = checkSchema.parse(
      await readCappedRequestJson(request, STORE_CHECK_BODY_LIMIT)
    );
    const keys: string[] = [];
    for (const raw of body.keys) {
      try {
        keys.push(assertSafePeerObjectKey(raw));
      } catch {
        return NextResponse.json({ error: 'Invalid object key' }, { status: 400 });
      }
    }
    const results = await checkPeerObjectsOnDisk(
      peer.id,
      keys.map((key) => ({ key, hash: body.hash === true })),
      { concurrency: 4 }
    );
    await touchPeerSeen(peer.id);
    return NextResponse.json({ results });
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
    console.error('Peer store check failed:', error);
    return NextResponse.json({ error: 'Check failed' }, { status: 500 });
  }
}
