import {
  CappedJsonError,
  readCappedRequestJson,
} from '@/lib/net/capped-json';
import {
  completePeerCheck,
  countPendingPeerChecks,
  loadPeerChecksForPeer,
} from '@/lib/peer/checks';
import { authenticatePeerBearer, touchPeerSeen } from '@/lib/peer/pairing';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/**
 * POST /api/peers/agent/check — the friend answers on-disk object checks
 * requested on `/api/peers/agent/work` (Part D).
 *
 * Body `{ results: [{ id, key, exists, size?, sha256?, error? }] }`. Only ids
 * belonging to this peer and still pending are recorded. Any other id (already
 * answered, cancelled meanwhile, or not theirs) is skipped without saying why,
 * so one stale id never rejects the rest of the batch. Completing the last pending check of a waiting
 * verify run evaluates and finishes it (race-safe: only one writer transitions
 * the run).
 */
export const revalidate = 0;

const CHECK_RESULTS_MAX = 500;
const CHECK_BODY_LIMIT = 1024 * 1024;

const resultSchema = z.object({
  id: z.string().min(1).max(128),
  key: z.string().min(1).max(1024),
  exists: z.boolean(),
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
  error: z.string().max(1000).optional(),
});

const checkResultsSchema = z.object({
  results: z.array(resultSchema).min(1).max(CHECK_RESULTS_MAX),
});

export async function POST(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 });
  }
  const peer = auth.peer;

  try {
    const body = checkResultsSchema.parse(
      await readCappedRequestJson(request, CHECK_BODY_LIMIT)
    );
    const ids = body.results.map((item) => item.id);
    if (new Set(ids).size !== ids.length) {
      return NextResponse.json(
        { error: 'Duplicate check id in results' },
        { status: 400 }
      );
    }

    const rows = await loadPeerChecksForPeer(peer.id, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const item of body.results) {
      const row = byId.get(item.id);
      if (row && row.objectKey !== item.key) {
        return NextResponse.json(
          { error: 'Check key does not match' },
          { status: 400 }
        );
      }
    }

    let processed = 0;
    for (const item of body.results) {
      const row = byId.get(item.id);
      if (!row || row.status !== 'pending') continue;
      const updated = await completePeerCheck(row.id, {
        exists: item.exists,
        size: item.size ?? null,
        sha256: item.sha256?.toLowerCase() ?? null,
        error: item.error ?? null,
      });
      if (updated) processed += 1;
    }

    const runIds = [...new Set(rows.map((row) => row.verifyRunId))];
    const pending = await countPendingPeerChecks(runIds);
    const completed: string[] = [];
    for (const runId of runIds) {
      if ((pending.get(runId) ?? 0) !== 0) continue;
      const { completeWaitingPeerVerify } = await import('@/lib/backup/verify-runs');
      if (await completeWaitingPeerVerify(runId)) completed.push(runId);
    }

    await touchPeerSeen(peer.id);
    return NextResponse.json({
      ok: true,
      processed,
      completed,
    });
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
    console.error('Peer check report failed:', error);
    return NextResponse.json({ error: 'Check report failed' }, { status: 500 });
  }
}
