import { cancelVerificationById } from '@/lib/backup/verify-cancel';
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
    const outcome = await cancelVerificationById(id);
    if (outcome.ok) {
      return NextResponse.json({ cancelled: true });
    }
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  } catch (error) {
    console.error('Error cancelling verification run:', error);
    return NextResponse.json(
      { error: 'Failed to cancel verification run' },
      { status: 500 }
    );
  }
}
