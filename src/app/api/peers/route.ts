import { isSessionAuthorized, requireLockedBrowserSession } from '@/lib/auth';
import {
  requireCredentialStepUp,
  VaultStepUpError,
} from '@/lib/crypto/vault-step-up';
import { buildRecoveryKit } from '@/lib/peer/recovery-kit';
import {
  acceptInvite,
  cancelInvite,
  createInvite,
  findPeerRow,
  getInstanceBaseUrl,
  listInvites,
  listPeers,
  listRemovedPeers,
  purgeRemovedPeer,
  removePeer,
  renamePeer,
  revokePeer,
  setInstanceBaseUrl,
  setPeerAcceptBackups,
  setPeerStoreLimit,
} from '@/lib/peer/pairing';
import { requestPeerInventory } from '@/lib/peer/inventory';
import { peerStoredBySummary, purgePeerStoredBackups } from '@/lib/peer/storage';
import { syncPeerNow } from '@/lib/peer/sync-worker';
import { bytesToGb, type PeerPublic } from '@/lib/peer/types';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

async function requireSession(request: NextRequest) {
  const ok = await isSessionAuthorized(request.headers.get('cookie'));
  if (!ok) {
    return NextResponse.json(
      { error: 'Session required to manage Bro Space' },
      { status: 401 }
    );
  }
  return null;
}

/**
 * Irreversible owner actions (purges). Browser session only: an API token is
 * refused even on an instance where the session check would otherwise pass.
 */
async function requireBrowserOwnerSession(request: NextRequest) {
  if (request.headers.get('authorization')) {
    return NextResponse.json(
      { error: 'Purging backups needs a browser session, not an API token' },
      { status: 403 }
    );
  }
  return requireSession(request);
}

/** GET /api/peers — list peers + invites + instance URL */
export async function GET(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;
  try {
    const [peerList, removedList, invites, instanceBaseUrl] = await Promise.all([
      listPeers(),
      listRemovedPeers(),
      listInvites(),
      getInstanceBaseUrl(),
    ]);
    return NextResponse.json({
      instanceBaseUrl,
      peers: await Promise.all(
        peerList.map(async (p) => ({
          ...p,
          quotaGb: Math.round(bytesToGb(p.quotaBytes) * 100) / 100,
          storedBy: await peerStoredBySummary(p.id).catch(() => EMPTY_STORED_BY),
        }))
      ),
      /** Removed friends whose stored copies are kept until `purgeAfter`. */
      removedPeers: removedList.map((p) => ({
        ...p,
        quotaGb: Math.round(bytesToGb(p.quotaBytes) * 100) / 100,
      })),
      invites: invites.map((i) => ({
        id: i.id,
        code: i.code,
        label: i.label,
        quotaBytes: i.quotaBytes,
        quotaGb: Math.round(bytesToGb(i.quotaBytes) * 100) / 100,
        status: i.status,
        expiresAt: i.expiresAt,
        createdAt: i.createdAt,
        localBaseUrl: i.localBaseUrl,
      })),
    });
  } catch (error) {
    console.error('Failed to list peers:', error);
    return NextResponse.json({ error: 'Failed to list peers' }, { status: 500 });
  }
}

const EMPTY_STORED_BY = { folders: 0, versions: 0, bytes: 0, lastUploadAt: null } as const;

/** Peer row for the UI: quota in GB next to the raw bytes. */
function withQuotaGb(peer: PeerPublic) {
  return { ...peer, quotaGb: Math.round(bytesToGb(peer.quotaBytes) * 100) / 100 };
}

const postSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('setBaseUrl'),
    baseUrl: z.string().min(1),
  }),
  z.object({
    action: z.literal('createInvite'),
    label: z.string().min(1).max(80).default('LazyBackup'),
    quotaGb: z.coerce.number().min(1).max(100000),
  }),
  z.object({
    action: z.literal('acceptInvite'),
    inviteCode: z.string().min(10),
    label: z.string().min(1).max(80).default('LazyBackup'),
  }),
  z.object({
    action: z.literal('cancelInvite'),
    inviteId: z.string().min(1),
  }),
  z.object({
    action: z.literal('revokePeer'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('renamePeer'),
    peerId: z.string().min(1),
    name: z.string().min(1).max(80),
  }),
  z.object({
    action: z.literal('removePeer'),
    peerId: z.string().min(1),
    deleteNow: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('purgePeer'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('recoveryKit'),
    peerId: z.string().min(1),
    /** Fresh step-up proof: current password, or a stepUpToken from the passkey flow. */
    currentPassword: z.string().optional(),
    stepUpToken: z.string().min(20).optional(),
  }),
  z.object({
    action: z.literal('syncNow'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('requestInventory'),
    peerId: z.string().min(1),
  }),
  z.object({
    action: z.literal('setStoreLimit'),
    peerId: z.string().min(1),
    /** Owner cap in GB; null restores the agreed quota. */
    storeLimitGb: z.number().positive().max(100000).nullable(),
  }),
  z.object({
    action: z.literal('setAcceptBackups'),
    peerId: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.object({
    action: z.literal('purgeStoredBackups'),
    peerId: z.string().min(1),
  }),
]);

export async function POST(request: NextRequest) {
  const denied = await requireSession(request);
  if (denied) return denied;

  try {
    const body = postSchema.parse(await request.json());

    if (body.action === 'setBaseUrl') {
      await setInstanceBaseUrl(body.baseUrl);
      return NextResponse.json({ instanceBaseUrl: body.baseUrl.replace(/\/+$/, '') });
    }

    if (body.action === 'createInvite') {
      const created = await createInvite({
        label: body.label,
        quotaGb: body.quotaGb,
      });
      return NextResponse.json(
        {
          inviteCode: created.inviteCode,
          expiresAt: created.expiresAt,
          quotaGb: body.quotaGb,
        },
        { status: 201 }
      );
    }

    if (body.action === 'acceptInvite') {
      const peer = await acceptInvite({
        inviteCode: body.inviteCode,
        localLabel: body.label,
      });
      return NextResponse.json(peer, { status: 201 });
    }

    if (body.action === 'cancelInvite') {
      await cancelInvite(body.inviteId);
      return NextResponse.json({ success: true });
    }

    if (body.action === 'renamePeer') {
      const peer = await renamePeer(body.peerId, body.name);
      return NextResponse.json({
        peer: {
          ...peer,
          quotaGb: Math.round(bytesToGb(peer.quotaBytes) * 100) / 100,
        },
      });
    }

    if (body.action === 'removePeer') {
      const result = await removePeer(body.peerId, { deleteNow: body.deleteNow === true });
      if (!result) {
        return NextResponse.json({ error: 'Peer not found' }, { status: 404 });
      }
      return NextResponse.json(result);
    }

    if (body.action === 'recoveryKit') {
      // Same protection as minting an API token: a locked browser session plus
      // fresh step-up. Bearer tokens never reach this branch (cookie auth only).
      const cookie = request.headers.get('cookie');
      const locked = await requireLockedBrowserSession(cookie);
      if (!locked) {
        return NextResponse.json(
          { error: 'Session required to make a recovery kit' },
          { status: 401 }
        );
      }
      await requireCredentialStepUp(
        { currentPassword: body.currentPassword, stepUpToken: body.stepUpToken },
        cookie,
        request
      );
      const result = await buildRecoveryKit(body.peerId);
      return NextResponse.json(
        result.status === 'ready'
          ? { status: 'ready', kit: result.kit }
          : { status: 'rotating' },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (body.action === 'purgePeer') {
      const denied = await requireBrowserOwnerSession(request);
      if (denied) return denied;
      const result = await purgeRemovedPeer(body.peerId);
      if (!result) {
        return NextResponse.json({ error: 'Removed friend not found' }, { status: 404 });
      }
      return NextResponse.json({ purged: true, freedBytes: result.freedBytes });
    }

    if (body.action === 'syncNow') {
      return NextResponse.json(await syncPeerNow(body.peerId));
    }

    if (body.action === 'requestInventory') {
      await requestPeerInventory(body.peerId);
      return NextResponse.json({ ok: true });
    }

    if (body.action === 'setStoreLimit') {
      const peer = await setPeerStoreLimit(body.peerId, body.storeLimitGb);
      if (!peer) {
        return NextResponse.json({ error: 'Peer not found' }, { status: 404 });
      }
      return NextResponse.json({ peer: withQuotaGb(peer) });
    }

    if (body.action === 'setAcceptBackups') {
      const peer = await setPeerAcceptBackups(body.peerId, body.enabled);
      if (!peer) {
        return NextResponse.json({ error: 'Peer not found' }, { status: 404 });
      }
      return NextResponse.json({ peer: withQuotaGb(peer) });
    }

    if (body.action === 'purgeStoredBackups') {
      const denied = await requireBrowserOwnerSession(request);
      if (denied) return denied;
      if (!(await findPeerRow(body.peerId))) {
        return NextResponse.json({ error: 'Peer not found' }, { status: 404 });
      }
      const result = await purgePeerStoredBackups(body.peerId);
      return NextResponse.json({ purged: true, usedBytes: result.usedBytes });
    }

    await revokePeer(body.peerId);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof VaultStepUpError) {
      return NextResponse.json(
        { error: error.message },
        {
          status: error.status,
          headers: error.retryAfterSec
            ? { 'Retry-After': String(error.retryAfterSec) }
            : undefined,
        }
      );
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Validation error', details: error.issues },
        { status: 400 }
      );
    }
    console.error('Peer action failed:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Peer action failed' },
      { status: 400 }
    );
  }
}
