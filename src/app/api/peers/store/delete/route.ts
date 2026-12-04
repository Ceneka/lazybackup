import { authenticatePeerBearer, touchPeerSeen } from '@/lib/peer/pairing';
import { deletePeerObjectFiles } from '@/lib/peer/storage';
import { publicUploadErrorMessage } from '@/lib/peer/upload-errors';
import { CappedJsonError, readCappedRequestJson } from '@/lib/net/capped-json';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * POST /api/peers/store/delete — batch delete for the calling peer.
 * Body: {"keys": ["…", …]} (1–500 keys). Idempotent: missing keys are skipped.
 * Response: {"deleted": n, "usedBytes": n}. Auth: Bearer lbpeer_… (checked here).
 */

const MAX_KEYS = 500;
const MAX_KEY_CHARS = 512;
const DELETE_BODY_LIMIT = 512 * 1024;

const deleteSchema = z.object({
  keys: z.array(z.string().min(1).max(MAX_KEY_CHARS)).min(1).max(MAX_KEYS),
});

export async function POST(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  try {
    const body = deleteSchema.parse(await readCappedRequestJson(request, DELETE_BODY_LIMIT));
    const result = await deletePeerObjectFiles(peer.id, body.keys);
    await touchPeerSeen(peer.id);
    return NextResponse.json(result);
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
    const { status, message } = publicUploadErrorMessage(error);
    return NextResponse.json({ error: message }, { status });
  }
}
