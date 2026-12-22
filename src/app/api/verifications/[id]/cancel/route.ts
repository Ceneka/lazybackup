import { cancelVerifyRun } from '@/lib/backup/verify-runs';
import { db } from '@/lib/db';
import { verifyRuns } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/verifications/:id/cancel — stop a running check in this process.
 *
 * 404 when there is no such row, or when it says `running` but no job is
 * registered here (started by another instance). 409 when it already finished.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const entry = await db.query.verifyRuns.findFirst({
      where: eq(verifyRuns.id, id),
      columns: { id: true, status: true, result: true, logOutput: true },
    });
    if (!entry) {
      return NextResponse.json({ error: 'Verification run not found' }, { status: 404 });
    }
    if (entry.status !== 'running' && entry.status !== 'waiting') {
      return NextResponse.json(
        { error: 'Verification already finished; nothing to cancel' },
        { status: 409 }
      );
    }
    if (cancelVerifyRun(id)) {
      // The job may have just handed over to the friend: end that wait as well.
      const { cancelWaitingPeerVerify } = await import('@/lib/peer/checks');
      await cancelWaitingPeerVerify(id);
      return NextResponse.json({ cancelled: true });
    }
    if (entry.status === 'waiting') {
      // Bro Space checks hold a `waiting` row between sync passes (Part D);
      // cancelling one finishes it and drops pending checks atomically.
      const { cancelWaitingPeerVerify } = await import('@/lib/peer/checks');
      if (await cancelWaitingPeerVerify(id)) {
        return NextResponse.json({ cancelled: true });
      }
      return NextResponse.json(
        { error: 'Verification already finished; nothing to cancel' },
        { status: 409 }
      );
    }
    return NextResponse.json(
      {
        error:
          'This verification is not active in this process (started before a restart or by another instance); it cannot be cancelled from here',
      },
      { status: 404 }
    );
  } catch (error) {
    console.error('Error cancelling verification run:', error);
    return NextResponse.json(
      { error: 'Failed to cancel verification run' },
      { status: 500 }
    );
  }
}
