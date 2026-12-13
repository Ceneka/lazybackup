import { cancelRun } from '@/lib/backup/run-control';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

/**
 * POST /api/history/:id/cancel — stop a running backup in this process.
 *
 * 404 when there is no such history row, or when the row says `running` but no
 * run is registered here (started before a restart / by another instance: it
 * cannot be aborted from this process). 409 when the run already finished.
 *
 * The abort kills the child processes the run spawned; the runner records the
 * run as failed with "Cancelled by user" and does not fire the failure webhook.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const entry = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      columns: { id: true, status: true },
    });
    if (!entry) {
      return NextResponse.json(
        { error: 'Backup history entry not found' },
        { status: 404 }
      );
    }
    if (entry.status !== 'running') {
      return NextResponse.json(
        { error: 'Run already finished; nothing to cancel' },
        { status: 409 }
      );
    }
    if (!cancelRun(id)) {
      return NextResponse.json(
        {
          error:
            'This run is not active in this process (started before a restart or by another instance); it cannot be cancelled from here',
        },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Cancellation requested',
      historyId: id,
    });
  } catch (error) {
    console.error('Error cancelling backup run:', error);
    return NextResponse.json(
      { error: 'Failed to cancel backup run' },
      { status: 500 }
    );
  }
}
