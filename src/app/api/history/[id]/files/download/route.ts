import {
  checkHistoryFilesDownload,
  downloadHistoryFiles,
} from '@/lib/backup/file-browser';
import { contentDispositionAttachment } from '@/lib/backup/restore-eligibility';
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
import { Readable } from 'stream';

// GET /api/history/[id]/files/download?path=… — download files (plaintext)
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
    const paths = request.nextUrl.searchParams.getAll('path');
    if (paths.length === 0) {
      return NextResponse.json(
        { error: 'Provide at least one path query parameter' },
        { status: 400 }
      );
    }
    if (request.nextUrl.searchParams.get('check') === '1') {
      const checked = await checkHistoryFilesDownload(id, paths, {
        signal: request.signal,
      });
      if (checked.status === 'indexing') {
        return NextResponse.json(checked, { status: 202 });
      }
      if (checked.status === 'waiting') {
        return NextResponse.json(
          peerRecallWaitingResponse(checked.recallId, checked.message),
          { status: 202 }
        );
      }
      return NextResponse.json(checked, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    }
    const result = await downloadHistoryFiles(id, paths, {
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
    const headers: Record<string, string> = {
      'Content-Type': result.contentType,
      'Content-Disposition': contentDispositionAttachment(result.filename),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    };
    if (result.contentLength != null) {
      headers['Content-Length'] = String(result.contentLength);
    }
    const nodeStream = result.stream;
    const onAbort = () => nodeStream.destroy();
    if (request.signal.aborted) nodeStream.destroy();
    else request.signal.addEventListener('abort', onAbort, { once: true });
    nodeStream.once('close', () => request.signal.removeEventListener('abort', onAbort));
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;
    return new NextResponse(webStream, { headers });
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
      error instanceof Error ? error.message : 'Failed to download backup files';
    const status = httpStatusForRestoreError(error);
    if (status >= 500) {
      console.error(`Failed to download files of backup ${id}:`, error);
    }
    return NextResponse.json({ error: message }, { status });
  }
}
