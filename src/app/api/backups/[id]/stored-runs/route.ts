import { scanStoredRuns } from '@/lib/backup/stored-runs';
import { StoredRunsRequestError } from '@/lib/backup/stored-runs/types';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

/**
 * GET /api/backups/:id/stored-runs
 *
 * Read-only: list backups at this backup's destination that have no history
 * row. Allowed for read_only API tokens.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    if (process.env.NEXT_RUNTIME && process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Finding backups in storage is only available in the Node.js runtime' },
        { status: 503 }
      );
    }
    const result = await scanStoredRuns(id);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof StoredRunsRequestError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Failed to scan stored backups:', error);
    return NextResponse.json(
      {
        error: 'Failed to scan stored backups',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
