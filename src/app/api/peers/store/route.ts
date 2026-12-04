import { authenticatePeerBearer, touchPeerSeen } from '@/lib/peer/pairing';
import {
  deletePeerObjectFile,
  ingestPeerObjectUpload,
  listPeerObjectsPage,
  openPeerObjectStream,
} from '@/lib/peer/storage';
import {
  assertDeclaredUploadSize,
  PeerUploadLimitError,
} from '@/lib/peer/upload-limit';
import { publicUploadErrorMessage } from '@/lib/peer/upload-errors';
import {
  assertLazybroStoreKey,
  decodeStoreCursor,
  effectiveStoreLimitBytes,
  isLazybroPeer,
  parseStoreListLimit,
} from '@/lib/peer/store-policy';
import { NextRequest, NextResponse } from 'next/server';
import { Readable } from 'stream';

/**
 * Peer opaque object store.
 * Auth: Bearer lbpeer_… (inbound token for this peer).
 *
 * GET    /api/peers/store                       — list objects (metadata)
 *          ?prefix=…&limit=…&cursor=…           — optional page of a key-sorted listing
 * PUT    /api/peers/store?key=…                 — upload body
 *          X-Lazybro-Create-Only: 1             — 409 if the key already exists
 *          X-Lazybro-Sha256: <hex>              — 422 (nothing stored) on mismatch
 * GET    /api/peers/store?key=…                 — download
 * DELETE /api/peers/store?key=…                 — delete (prunes empty folders)
 * POST   /api/peers/store/delete                — batch delete {keys: string[]}
 *
 * LazyBro peers may only write the `v1/f/…` and `v1/k/…` layout (see store-policy.ts),
 * and nothing is written while the owner has paused backups (`accept_backups = 0`).
 */

const SHA256_HEX = /^[0-9a-f]{64}$/;

async function requirePeer(request: NextRequest) {
  const auth = await authenticatePeerBearer(request.headers.get('authorization'));
  if (!auth) {
    return { error: NextResponse.json({ error: 'Unauthorized peer' }, { status: 401 }) };
  }
  return { peer: auth.peer };
}

function errorResponse(error: unknown): NextResponse {
  const { status, message } = publicUploadErrorMessage(error);
  return NextResponse.json({ error: message }, { status });
}

export async function GET(request: NextRequest) {
  const auth = await requirePeer(request);
  if ('error' in auth && auth.error) return auth.error;
  const peer = auth.peer!;
  await touchPeerSeen(peer.id);

  const params = request.nextUrl.searchParams;
  const key = params.get('key');
  if (!key) {
    try {
      const prefix = params.get('prefix') ?? undefined;
      const cursor = params.get('cursor');
      // No paging params: the full listing, as before (older LazyBackup peers on the
      // direct transport read it this way and would silently miss objects past a page).
      const paged = Boolean(prefix || params.get('limit') || cursor);
      const limit = paged ? parseStoreListLimit(params.get('limit')) : Number.MAX_SAFE_INTEGER;
      const page = await listPeerObjectsPage(peer.id, {
        prefix: prefix || undefined,
        after: cursor ? decodeStoreCursor(cursor) : undefined,
        limit,
      });
      return NextResponse.json({
        peerId: peer.id,
        quotaBytes: peer.quotaBytes,
        usedBytes: peer.usedBytes,
        storeLimitBytes: effectiveStoreLimitBytes(peer.quotaBytes, peer.storeLimitBytes),
        acceptBackups: peer.acceptBackups !== false,
        objects: page.objects,
        nextCursor: page.nextCursor,
      });
    } catch (error) {
      return errorResponse(error);
    }
  }

  try {
    const data = await openPeerObjectStream(peer.id, key);
    return new NextResponse(Readable.toWeb(data.stream) as never, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(data.size),
      },
    });
  } catch {
    return NextResponse.json({ error: 'Object not found' }, { status: 404 });
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requirePeer(request);
  if ('error' in auth && auth.error) return auth.error;
  const peer = auth.peer!;

  const key = request.nextUrl.searchParams.get('key');
  if (!key) {
    return NextResponse.json({ error: 'key query parameter is required' }, { status: 400 });
  }

  try {
    if (isLazybroPeer(peer)) {
      // Checked on the raw key, before any normalisation, so only the exact layout passes.
      assertLazybroStoreKey(key);
    }
    if (peer.acceptBackups === false) {
      throw new PeerUploadLimitError('Your friend paused backups to their LazyBackup', 403);
    }

    const sha256Header = request.headers.get('x-lazybro-sha256');
    let expectedSha256: string | undefined;
    if (sha256Header !== null) {
      const normalized = sha256Header.trim().toLowerCase();
      if (!SHA256_HEX.test(normalized)) {
        throw new PeerUploadLimitError('X-Lazybro-Sha256 must be 64 hex characters', 400);
      }
      expectedSha256 = normalized;
    }
    const createOnly = request.headers.get('x-lazybro-create-only') === '1';

    const storeLimit = effectiveStoreLimitBytes(peer.quotaBytes, peer.storeLimitBytes);
    const declaredBytes = assertDeclaredUploadSize({
      contentLengthHeader: request.headers.get('content-length'),
      quotaBytes: storeLimit,
    });
    const result = await ingestPeerObjectUpload({
      peerId: peer.id,
      objectKey: key,
      quotaBytes: storeLimit,
      declaredBytes,
      body: request.body,
      createOnly,
      expectedSha256,
    });
    await touchPeerSeen(peer.id);
    return NextResponse.json(result);
  } catch (error) {
    if (!(error instanceof PeerUploadLimitError)) {
      console.error('Peer store PUT failed:', error);
    }
    return errorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requirePeer(request);
  if ('error' in auth && auth.error) return auth.error;
  const peer = auth.peer!;

  const key = request.nextUrl.searchParams.get('key');
  if (!key) {
    return NextResponse.json({ error: 'key query parameter is required' }, { status: 400 });
  }

  try {
    const result = await deletePeerObjectFile(peer.id, key);
    await touchPeerSeen(peer.id);
    return NextResponse.json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
