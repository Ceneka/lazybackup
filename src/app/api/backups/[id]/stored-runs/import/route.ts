import { READ_ONLY_DENIED, resolvePermissionAuth } from '@/lib/auth';
import { importStoredRuns } from '@/lib/backup/stored-runs';
import {
  storedRunsImportSchema,
  StoredRunsRequestError,
} from '@/lib/backup/stored-runs/types';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

/**
 * POST /api/backups/:id/stored-runs/import
 *
 * Body `{ confirm: true, ids: [...] }`. Import the selected backups found in
 * storage as successful history rows. Not allowed for read_only tokens.
 */
export async function POST(
  request: NextRequest,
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
    const auth = await resolvePermissionAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (auth.apiToken?.permissions.includes('read_only')) {
      return NextResponse.json({ error: READ_ONLY_DENIED }, { status: 403 });
    }
    const rawBody = await request.json().catch(() => ({}));
    const parsed = storedRunsImportSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'Refusing to import backups: pass confirm=true and at least one id',
          details: parsed.error.issues,
        },
        { status: 400 }
      );
    }
    const result = await importStoredRuns(id, parsed.data);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof StoredRunsRequestError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('Failed to import stored backups:', error);
    return NextResponse.json(
      {
        error: 'Failed to import stored backups',
        details: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 }
    );
  }
}
