import { listHistoryFiles } from '@/lib/backup/file-browser';
import { httpStatusForRestoreError } from '@/lib/backup/restore-errors';
import {
  READ_ONLY_FILES_DENIED,
  authAllowsWrite,
  resolvePermissionAuth,
} from '@/lib/auth';
import {
  PeerRecallBlockedError,
  PeerRecallFailedError,
  PeerRecallPendingError,
  peerRecallWaitingResponse,
} from '@/lib/peer/recall';
import { NextRequest, NextResponse } from 'next/server';

// GET /api/history/[id]/files — list or search files inside a backup run
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    if (process.env.NEXT_RUNTIME !== 'nodejs') {
      return NextResponse.json(
        { error: 'Not in Node.js environment' },
        { status: 500 }
      );
    }
    const auth = await resolvePermissionAuth(
      request.headers.get('cookie'),
      request.headers.get('authorization')
    );
    if (!auth.authorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!authAllowsWrite(auth)) {
      return NextResponse.json({ error: READ_ONLY_FILES_DENIED }, { status: 403 });
    }
    const searchParams = request.nextUrl.searchParams;
    const result = await listHistoryFiles(id, {
      path: searchParams.get('path'),
      search: searchParams.get('search'),
      cursor: searchParams.get('cursor'),
      limit: searchParams.get('limit'),
      signal: request.signal,
    });
    if (result.status === 'indexing') {
      return NextResponse.json(result, { status: 202 });
    }
    if (result.status === 'waiting') {
      return NextResponse.json(
        peerRecallWaitingResponse(result.recallId, result.message),
        { status: 202 }
      );
    }
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof PeerRecallPendingError) {
      return NextResponse.json(
        peerRecallWaitingResponse(error.recallId, error.message),
        { status: 202 }
      );
    }
    if (error instanceof PeerRecallBlockedError || error instanceof PeerRecallFailedError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const message =
      error instanceof Error ? error.message : 'Failed to list backup files';
    const status = httpStatusForRestoreError(error);
    if (status >= 500) {
      console.error(`Failed to list files of backup ${id}:`, error);
    }
    return NextResponse.json({ error: message }, { status });
  }
}
