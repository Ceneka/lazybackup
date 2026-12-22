import { getVerifyRunView } from '@/lib/backup/verify-runs';
import { isAuthorized } from '@/lib/auth';
import { NextRequest, NextResponse } from 'next/server';

/** GET /api/verifications/[id] — one verification/repair run including its log. */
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
    const view = await getVerifyRunView(id);
    if (!view) {
      return NextResponse.json({ error: 'Verification run not found' }, { status: 404 });
    }
    return NextResponse.json(view);
  } catch (error) {
    console.error('Error fetching verification run:', error);
    return NextResponse.json(
      { error: 'Failed to fetch verification run' },
      { status: 500 }
    );
  }
}
