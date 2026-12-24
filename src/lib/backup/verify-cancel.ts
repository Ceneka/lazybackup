import { cancelVerifyRun } from '@/lib/backup/verify-runs';
import { db } from '@/lib/db';
import { verifyRuns } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

export type CancelVerificationOutcome =
  | { ok: true; cancelled: true }
  | { ok: false; status: 404 | 409; error: string };

export async function cancelVerificationById(
  id: string
): Promise<CancelVerificationOutcome> {
  const entry = await db.query.verifyRuns.findFirst({
    where: eq(verifyRuns.id, id),
    columns: { id: true, status: true, result: true, logOutput: true },
  });
  if (!entry) {
    return { ok: false, status: 404, error: 'Verification run not found' };
  }
  if (entry.status !== 'running' && entry.status !== 'waiting') {
    return {
      ok: false,
      status: 409,
      error: 'Verification already finished; nothing to cancel',
    };
  }
  if (cancelVerifyRun(id)) {
    // The job may have just handed over to the friend: end that wait as well.
    const { cancelWaitingPeerVerify } = await import('@/lib/peer/checks');
    await cancelWaitingPeerVerify(id);
    return { ok: true, cancelled: true };
  }
  if (entry.status === 'waiting') {
    // Bro Space checks hold a `waiting` row between sync passes; cancelling one
    // finishes it and drops pending checks atomically.
    const { cancelWaitingPeerVerify } = await import('@/lib/peer/checks');
    if (await cancelWaitingPeerVerify(id)) {
      return { ok: true, cancelled: true };
    }
    return {
      ok: false,
      status: 409,
      error: 'Verification already finished; nothing to cancel',
    };
  }
  return {
    ok: false,
    status: 404,
    error:
      'This verification is not active in this process (started before a restart or by another instance); it cannot be cancelled from here',
  };
}
