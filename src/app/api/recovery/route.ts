import { recoveryPostSchema } from '@/lib/recovery/schemas';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isSessionAuthorized } from '@/lib/auth';
import { requestPeerInventory } from '@/lib/peer/inventory';
import { CappedJsonError, PEER_PAIR_JSON_LIMIT, readCappedRequestJson } from '@/lib/net/capped-json';
import { importRecoveryKit } from '@/lib/recovery/import-kit';
import { RecoveryError } from '@/lib/recovery/errors';
import {
  cancelRecoveryJob,
  discardRecoveryJob,
  startRecoveryDownload,
  startRecoveryFetch,
} from '@/lib/recovery/fetch';
import { listS3RecoveryArchives, downloadS3RecoveryArchive } from '@/lib/recovery/s3-source';
import { listSshRecoveryArchives, downloadSshRecoveryArchive } from '@/lib/recovery/ssh-source';
import {
  buildRecoveryState,
  requireRecoveryFreshForArchive,
  requireRecoveryPeer,
  stageInstanceRestore,
} from '@/lib/recovery/service';

const NO_STORE = { 'Cache-Control': 'no-store' };

async function requireSession(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'));
  if (!ok) {
    return NextResponse.json({ error: 'Session required for recovery' }, { status: 401, headers: NO_STORE });
  }
  return null;
}

function errorResponse(error: unknown) {
  if (error instanceof RecoveryError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof CappedJsonError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof z.ZodError) {
    return NextResponse.json({ error: 'Validation error', details: error.issues }, { status: 400, headers: NO_STORE });
  }
  const message = error instanceof Error ? error.message : 'Recovery failed';
  // Peer/recall errors carry user-facing text; anything else is logged, not echoed.
  console.error('Recovery request failed:', error);
  return NextResponse.json({ error: message }, { status: 400, headers: NO_STORE });
}

/** GET /api/recovery — state of a rebuild from an archive. */
export async function GET(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    return NextResponse.json(await buildRecoveryState(), { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}

/** POST /api/recovery — importKit | requestInventory | fetch | list/download archives | stage. */
export async function POST(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const body = recoveryPostSchema.parse(await readCappedRequestJson(request, PEER_PAIR_JSON_LIMIT));

    if (body.action === 'importKit') {
      const imported = await importRecoveryKit(body.kit);
      return NextResponse.json({ imported }, { headers: NO_STORE });
    }

    if (body.action === 'requestInventory') {
      const peer = await requireRecoveryPeer();
      await requestPeerInventory(peer.id);
      return NextResponse.json({ requested: true }, { headers: NO_STORE });
    }

    if (body.action === 'fetch') {
      const peer = await requireRecoveryPeer();
      const job = await startRecoveryFetch({ peerId: peer.id, objectKey: body.objectKey });
      return NextResponse.json({ job }, { headers: NO_STORE });
    }

    if (body.action === 'listS3') {
      await requireRecoveryFreshForArchive();
      const candidates = await listS3RecoveryArchives(body.connection);
      return NextResponse.json({ candidates }, { headers: NO_STORE });
    }

    if (body.action === 'listSsh') {
      await requireRecoveryFreshForArchive();
      const candidates = await listSshRecoveryArchives(body.connection);
      return NextResponse.json({ candidates }, { headers: NO_STORE });
    }

    if (body.action === 'downloadS3') {
      await requireRecoveryFreshForArchive();
      const job = await startRecoveryDownload({
        source: 's3',
        objectKey: body.objectKey,
        totalBytes: body.sizeBytes ?? null,
        download: async (destPath, { signal, onProgress }) => {
          await downloadS3RecoveryArchive(body.connection, body.objectKey, destPath, {
            signal,
            onProgress,
            expectedBytes: body.sizeBytes ?? null,
          });
        },
      });
      return NextResponse.json({ job }, { headers: NO_STORE });
    }

    if (body.action === 'downloadSsh') {
      await requireRecoveryFreshForArchive();
      const job = await startRecoveryDownload({
        source: 'ssh',
        objectKey: body.objectKey,
        totalBytes: body.sizeBytes ?? null,
        download: async (destPath, { signal, onProgress }) => {
          await downloadSshRecoveryArchive(body.connection, body.objectKey, destPath, {
            signal,
            onProgress,
            expectedBytes: body.sizeBytes ?? null,
          });
        },
      });
      return NextResponse.json({ job }, { headers: NO_STORE });
    }

    if (body.action === 'cancel') {
      return NextResponse.json({ cancelled: await cancelRecoveryJob() }, { headers: NO_STORE });
    }

    if (body.action === 'discard') {
      return NextResponse.json({ discarded: await discardRecoveryJob() }, { headers: NO_STORE });
    }

    const marker = await stageInstanceRestore(body.passphrase);
    return NextResponse.json({ staged: marker }, { headers: NO_STORE });
  } catch (error) {
    return errorResponse(error);
  }
}
