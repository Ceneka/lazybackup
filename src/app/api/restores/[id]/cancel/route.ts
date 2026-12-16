import { cancelRestore } from '@/lib/backup/restore-control';
import { db } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/restores/:id/cancel — stop a running restore in this process.
 *
 * 404 when there is no such restore row, or when it says `running` but no job
 * is registered here (started before a restart / by another instance). 409 when
 * it already finished. The job's runner records the row as failed with
 * "Cancelled by user" and logs that the target may be partially modified.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const entry = await db.query.restoreRuns.findFirst({
      where: eq(restoreRuns.id, id),
      columns: { id: true, status: true },
    });
    if (!entry) {
      return NextResponse.json({ error: 'Restore run not found' }, { status: 404 });
    }
    if (entry.status !== 'running') {
      return NextResponse.json(
        { error: 'Restore already finished; nothing to cancel' },
        { status: 409 }
      );
    }
    if (!cancelRestore(id)) {
      return NextResponse.json(
        {
          error:
            'This restore is not active in this process (started before a restart or by another instance); it cannot be cancelled from here',
        },
        { status: 404 }
      );
    }
    return NextResponse.json({ cancelled: true });
  } catch (error) {
    console.error('Error cancelling restore run:', error);
    return NextResponse.json(
      { error: 'Failed to cancel restore run' },
      { status: 500 }
    );
  }
}
