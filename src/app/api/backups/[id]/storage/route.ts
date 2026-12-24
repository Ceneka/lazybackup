import {
  BackupStorageNotFoundError,
  BackupStorageRuntimeError,
  getBackupStorageSummary,
} from '@/lib/backup/storage-query';
import { NextRequest, NextResponse } from 'next/server';

export const revalidate = 0;

/**
 * GET /api/backups/:id/storage
 * Summarize files currently stored at this backup's destination. Cached per
 * backup (5 min stale-while-revalidate); `?refresh=1` re-measures once the
 * entry is at least 60 s old.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;

  try {
    const refresh = request.nextUrl.searchParams.get('refresh') === '1';
    return NextResponse.json(await getBackupStorageSummary(id, { refresh }));
  } catch (error) {
    console.error('Failed to summarize backup destination:', error);
    if (error instanceof BackupStorageNotFoundError) {
      return NextResponse.json(
        { error: 'Backup configuration not found' },
        { status: 404 }
      );
    }
    if (error instanceof BackupStorageRuntimeError) {
      return NextResponse.json({ error: error.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: 'Failed to summarize backup destination' },
      { status: 500 }
    );
  }
}
