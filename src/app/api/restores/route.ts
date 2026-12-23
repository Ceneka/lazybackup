import { listRestoreRuns } from '@/lib/backup/restore-query';
import { isAuthorized } from '@/lib/auth';
import { NextRequest, NextResponse } from 'next/server';

/**
 * GET /api/restores — restore attempts, newest first.
 *
 * Filters: `configId`, `historyId` (restores of one run), `limit`.
 * The list omits `logOutput`; GET /api/restores/[id] serves it.
 */
export async function GET(request: NextRequest) {
  const authorized = await isAuthorized(
    request.headers.get('cookie'),
    request.headers.get('authorization')
  );
  if (!authorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const result = await listRestoreRuns({
      configId: searchParams.get('configId'),
      historyId: searchParams.get('historyId'),
      limit: searchParams.get('limit'),
    });
    return NextResponse.json(result);
  } catch (error) {
    console.error('Error fetching restore runs:', error);
    return NextResponse.json(
      { error: 'Failed to fetch restore runs' },
      { status: 500 }
    );
  }
}
