import { getPendingRestoreResult } from '@/lib/backup/restore-runs';
import { parseRestoreTargetSummary } from '@/lib/backup/restore-target-summary';
import { isAuthorized } from '@/lib/auth';
import { db } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { getLiveLogSnapshot } from '@/lib/events/run-live-log';
import { eq } from 'drizzle-orm';
import { NextRequest, NextResponse } from 'next/server';

/** GET /api/restores/[id] — one restore attempt including its capped log. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authorized = await isAuthorized(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { id } = await params;
    const row = await db.query.restoreRuns.findFirst({
      where: eq(restoreRuns.id, id),
    });
    if (!row) {
      // A still-pending Bro recall dropped its placeholder row; report the
      // remembered waiting outcome (TTL 1 h) as if it were a row.
      const pending = getPendingRestoreResult(id);
      if (pending) {
        return NextResponse.json(pending);
      }
      return NextResponse.json({ error: 'Restore run not found' }, { status: 404 });
    }

    const { targetSummary, ...rest } = row;
    const live =
      row.status === 'running' ? getLiveLogSnapshot('restore', id) : null;
    return NextResponse.json({
      ...rest,
      ...(live
        ? { logOutput: live.log, liveLog: true, livePhase: live.phase }
        : {}),
      target: parseRestoreTargetSummary(targetSummary),
    });
  } catch (error) {
    console.error('Error fetching restore run:', error);
    return NextResponse.json(
      { error: 'Failed to fetch restore run' },
      { status: 500 }
    );
  }
}
