import { loadRestoreDetail } from '@/lib/backup/restore-query';
import { isAuthorized } from '@/lib/auth';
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
    const result = await loadRestoreDetail(id);
    if (result.kind === 'notFound') {
      return NextResponse.json({ error: 'Restore run not found' }, { status: 404 });
    }
    return NextResponse.json(result.payload);
  } catch (error) {
    console.error('Error fetching restore run:', error);
    return NextResponse.json(
      { error: 'Failed to fetch restore run' },
      { status: 500 }
    );
  }
}
