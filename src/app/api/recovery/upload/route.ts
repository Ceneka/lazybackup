import { NextRequest, NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { isSessionAuthorized } from '@/lib/auth';
import { csrfDecisionForSessionRequest } from '@/lib/auth/csrf';
import {
  abortRecoveryUpload,
  completeRecoveryUpload,
  prepareRecoveryUpload,
} from '@/lib/recovery/fetch';
import { recoveryUploadQuerySchema } from '@/lib/recovery/schemas';
import { requireRecoveryFreshForArchive } from '@/lib/recovery/service';
import { RecoveryError } from '@/lib/recovery/errors';
import { receiveRecoveryUpload, validateRecoveryUploadName } from '@/lib/recovery/upload';

const NO_STORE = { 'Cache-Control': 'no-store' };

function errorResponse(error: unknown) {
  if (error instanceof RecoveryError) {
    return NextResponse.json(
      { error: error.message },
      { status: error.status, headers: NO_STORE }
    );
  }
  if (error instanceof ZodError) {
    return NextResponse.json(
      { error: 'Validation error', details: error.issues },
      { status: 400, headers: NO_STORE }
    );
  }
  console.error('Recovery upload failed:', error);
  return NextResponse.json(
    { error: error instanceof Error ? error.message : 'Upload failed' },
    { status: 400, headers: NO_STORE }
  );
}

/**
 * POST /api/recovery/upload?name=<file>.tar.gz[.age] — stream an instance
 * archive into the recovery temp dir. Session + same-origin only; this route
 * is excluded from the auth middleware so large bodies are never buffered.
 */
export async function POST(request: NextRequest) {
  if (!(await isSessionAuthorized(request.headers.get('cookie')))) {
    return NextResponse.json(
      { error: 'Session required for recovery' },
      { status: 401, headers: NO_STORE }
    );
  }
  const csrf = csrfDecisionForSessionRequest({ method: 'POST', headers: request.headers });
  if (!csrf.ok) {
    return NextResponse.json({ error: csrf.reason }, { status: 403, headers: NO_STORE });
  }
  const mediaType = (request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/octet-stream') {
    return NextResponse.json(
      { error: 'Content-Type must be application/octet-stream' },
      { status: 415, headers: NO_STORE }
    );
  }

  let upload: Awaited<ReturnType<typeof prepareRecoveryUpload>> | null = null;
  try {
    const query = recoveryUploadQuerySchema.parse({
      name: request.nextUrl.searchParams.get('name') ?? undefined,
    });
    const filename = validateRecoveryUploadName(query.name);
    await requireRecoveryFreshForArchive();
    if (!request.body) {
      throw new RecoveryError('The uploaded file is empty.', 400);
    }
    const contentLengthHeader = request.headers.get('content-length')?.trim();
    const contentLength =
      contentLengthHeader && /^\d+$/.test(contentLengthHeader)
        ? Number(contentLengthHeader)
        : null;
    upload = await prepareRecoveryUpload({ filename });
    const { sizeBytes } = await receiveRecoveryUpload({
      body: request.body,
      localPath: upload.localPath,
      directory: upload.dirPath,
      contentLength,
      signal: AbortSignal.any([request.signal, upload.signal]),
    });
    const job = await completeRecoveryUpload({
      id: upload.id,
      filename: upload.filename,
      localPath: upload.localPath,
      dirPath: upload.dirPath,
      sizeBytes,
    });
    upload = null;
    return NextResponse.json({ job }, { headers: NO_STORE });
  } catch (error) {
    if (upload) {
      await abortRecoveryUpload(upload.id, upload.dirPath).catch(() => undefined);
    }
    return errorResponse(error);
  }
}
