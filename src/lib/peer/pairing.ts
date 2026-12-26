import { and, eq, inArray, isNull, like, lt, ne, or } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { timingSafeEqual } from 'crypto';
import { db } from '@/lib/db';
import {
  backupConfigs,
  backupHistory,
  peerDeletes,
  peerInvites,
  peerRecalls,
  peerRunObjects,
  peers,
  settings,
} from '@/lib/db/schema';
import {
  PEER_PAIR_RESPONSE_JSON_LIMIT,
  readCappedResponseJson,
} from '@/lib/net/capped-json';
import { peerUrlPolicy, validatePeerUrl } from '@/lib/net/url-guard';
import { validatePeerUrlResolved } from '@/lib/net/url-guard-resolve';
import { pinnedFetch } from '@/lib/net/pinned-fetch';
import {
  decodeInvitePayload,
  encodeInvitePayload,
  generateInviteCode,
  generateInviteSecret,
  generatePeerToken,
  hashInviteSecret,
  hashPeerToken,
  hashRemoteClientId,
  type InvitePayload,
} from './tokens';
import { isLazybroPeer } from './store-policy';
import {
  INSTANCE_BASE_URL_KEY,
  PEER_REMOVED_GRACE_MS,
  gbToBytes,
  redactPeer,
  type PeerPublic,
} from './types';
import { parsePeerArtifactPath } from './delivery-state';
import fs from 'fs/promises';
import type { Dirent } from 'fs';
import path from 'path';
import { peerRecallDir } from './recall';
import { peerDataDir } from './storage';
import { listStagedObjects, peerStagingDir, peerStagingTempDir } from './staging';
import { peerDedupDir, removePeerDedupCatalog } from './dedup-catalog';
import { invalidatePeerUsage } from './usage-cache';
import { reconcileAfterClientDisconnect, unverifiedStoredState } from './stored-state';

/** Uniform public error for invite not found / bad secret / quota / already used. */
export const PAIRING_FAILED_MESSAGE = 'Pairing failed';

function assertPeerUrlOrThrow(raw: string, message?: string): string {
  const result = validatePeerUrl(raw);
  if (!result.ok) {
    throw new Error(message || result.error);
  }
  return result.url.replace(/\/+$/, '');
}

export async function getInstanceBaseUrl(): Promise<string | null> {
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, INSTANCE_BASE_URL_KEY),
  });
  return row?.value?.trim() || null;
}

export async function setInstanceBaseUrl(url: string): Promise<void> {
  const trimmed = assertPeerUrlOrThrow(
    url.trim().replace(/\/+$/, ''),
    'Instance URL must use https:// for a public address, or a LAN/Tailscale address. Set ALLOW_PRIVATE_PEER_URLS=true for LAN.'
  );
  const existing = await db.query.settings.findFirst({
    where: eq(settings.key, INSTANCE_BASE_URL_KEY),
  });
  if (existing) {
    await db
      .update(settings)
      .set({ value: trimmed, updatedAt: new Date() })
      .where(eq(settings.key, INSTANCE_BASE_URL_KEY));
    return;
  }
  await db.insert(settings).values({
    id: nanoid(),
    key: INSTANCE_BASE_URL_KEY,
    value: trimmed,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

export async function listPeers(): Promise<PeerPublic[]> {
  // Removed friends live in their own list (listRemovedPeers); they are not active.
  const rows = await db.query.peers.findMany({ where: ne(peers.status, 'removed') });
  // History rows can still be `mailboxPending` for a few ms after the ACK
  // removed the staged file (ACK wins the race before the success row exists).
  // Keep this slim: /api/peers polls every 15 s, so pulling log_output /
  // config_snapshot for every pending row is pure page-cache pressure.
  // `deliveryState` is derived (waiting/failed), not a stored column.
  const pendingHistory = await db.query.backupHistory
    .findMany({
      where: eq(backupHistory.mailboxPending, true),
      columns: {
        id: true,
        configId: true,
        artifactPath: true,
        totalSize: true,
        transferredSize: true,
        startTime: true,
        mailboxPending: true,
      },
    })
    .catch(() => []);
  // Bucket once by peer id instead of rescanning every pending row per peer.
  // Index the element type explicitly: `typeof pendingHistory` is a union with
  // the `.catch(() => [])` branch, whose `push` parameter collapses to `never`.
  const pendingByPeer = new Map<string, (typeof pendingHistory)[number][]>();
  for (const history of pendingHistory) {
    const ref = parsePeerArtifactPath(history.artifactPath);
    if (!ref) continue;
    const bucket = pendingByPeer.get(ref.peerId);
    if (bucket) bucket.push(history);
    else pendingByPeer.set(ref.peerId, [history]);
  }
  // Deduplicated runs stage many objects for one history row (packs, indexes,
  // manifest): group by run so pendingSyncCount counts pending backups, not
  // files. A missing/already-removed tracking table degrades gracefully.
  const trackedByPeer = new Map<string, Map<string, string[]>>();
  try {
    const trackedRows = await db
      .select({
        peerId: peerRunObjects.peerId,
        historyId: peerRunObjects.historyId,
        objectKey: peerRunObjects.objectKey,
      })
      .from(peerRunObjects);
    for (const tracked of trackedRows) {
      let byHistory = trackedByPeer.get(tracked.peerId);
      if (!byHistory) {
        byHistory = new Map();
        trackedByPeer.set(tracked.peerId, byHistory);
      }
      const keys = byHistory.get(tracked.historyId);
      if (keys) keys.push(tracked.objectKey);
      else byHistory.set(tracked.historyId, [tracked.objectKey]);
    }
  } catch {
    // Slim test mocks / unavailable tracking table: fall back to file counts.
  }
  const out: PeerPublic[] = [];
  for (const row of rows) {
    const staged = new Map<string, { size: number; at: string }>();
    if (row.transport !== 'direct') {
      try {
        for (const object of await listStagedObjects(row.id)) {
          staged.set(object.key, { size: object.size, at: object.mtime });
        }
      } catch {
        // Missing staging dir = nothing waiting.
      }
    }
    const prefix = `peer://${row.id}/`;
    const covered = new Set<string>();
    const extraPending = new Map<string, { size: number; at: string }>();
    const pendingRunKeys = new Set<string>();
    const isDedupManifestKey = (key: string) =>
      key.endsWith('.chunks.json') && key.length > '.chunks.json'.length;
    for (const history of pendingByPeer.get(row.id) ?? []) {
      const artifactPath = history.artifactPath;
      if (!artifactPath?.startsWith(prefix)) continue;
      const key = artifactPath.slice(prefix.length);
      if (!key) continue;
      pendingRunKeys.add(key);
      const trackedKeys =
        trackedByPeer.get(row.id)?.get(history.id) ?? [];
      if (staged.has(key)) covered.add(key);
      for (const trackedKey of trackedKeys) {
        if (staged.has(trackedKey)) covered.add(trackedKey);
      }
      const manifestLike = isDedupManifestKey(key);
      if (manifestLike) {
        // A deduplicated run stages its packs/indexes under the manifest's
        // base `.lazybackup-chunks/`; cover them even without tracking rows
        // (manifest depth 1 or 2 relative to the base).
        const segments = key.split('/');
        const candidateBases = new Set<string>();
        candidateBases.add(segments.slice(0, -1).join('/'));
        if (segments.length >= 3) {
          candidateBases.add(segments.slice(0, -2).join('/'));
        }
        for (const base of candidateBases) {
          const chunkPrefix = base
            ? `${base}/.lazybackup-chunks/`
            : '.lazybackup-chunks/';
          for (const stagedKey of staged.keys()) {
            if (stagedKey.startsWith(chunkPrefix)) covered.add(stagedKey);
          }
        }
      }
      if (
        !staged.has(key) &&
        trackedKeys.length === 0 &&
        !manifestLike
      ) {
        extraPending.set(key, {
          size: history.totalSize ?? history.transferredSize ?? 0,
          at: new Date(history.startTime).toISOString(),
        });
      }
      if (
        (trackedKeys.length > 0 || manifestLike) &&
        !staged.has(key) &&
        !trackedKeys.some((trackedKey) => staged.has(trackedKey))
      ) {
        // Waiting deduplicated run with no staged object yet (race/reconcile).
        extraPending.set(`run:${history.id}`, {
          size: 0,
          at: new Date(history.startTime).toISOString(),
        });
      }
    }
    const untrackedStaged = [...staged.keys()].filter(
      (key) => !covered.has(key)
    );
    const pendingSyncCount = pendingRunKeys.size + untrackedStaged.length;
    const pendingBytes =
      [...staged.values(), ...extraPending.values()].reduce(
        (sum, item) => sum + item.size,
        0
      );
    const oldestPendingAt =
      [...staged.values(), ...extraPending.values()]
        .map((item) => item.at)
        .sort()[0] ?? null;
    out.push(
      redactPeer(row, {
        pendingSyncCount,
        pendingBytes,
        oldestPendingAt,
      })
    );
  }
  return out;
}

function normalizePeerUrlForCompare(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Refuse to pair this instance with itself. The invite code is checked too so a
 * changed Instance URL does not make a self-invite slip through.
 */
async function assertNotOwnInvite(payload: InvitePayload, ourBaseUrl: string): Promise<void> {
  const ownInvite = await db.query.peerInvites.findFirst({
    where: eq(peerInvites.code, payload.c),
  });
  if (ownInvite) {
    throw new Error("That's your own invite. Share it with your friend instead.");
  }
  if (
    ourBaseUrl &&
    payload.u &&
    normalizePeerUrlForCompare(ourBaseUrl) === normalizePeerUrlForCompare(payload.u)
  ) {
    throw new Error("That's your own invite. Share it with your friend instead.");
  }
}

async function findExistingPeerForRemote(options: {
  remotePeerId?: string | null;
  remoteBaseUrl?: string | null;
}): Promise<typeof peers.$inferSelect | null> {
  if (options.remotePeerId) {
    const byId = await db.query.peers.findFirst({
      where: eq(peers.remotePeerId, options.remotePeerId),
    });
    if (byId) return byId;
  }
  if (options.remoteBaseUrl) {
    const byUrl = await db.query.peers.findFirst({
      where: eq(peers.remoteBaseUrl, options.remoteBaseUrl),
    });
    if (byUrl) return byUrl;
  }
  return null;
}

/**
 * Inviter side: which existing row (if any) a pairing request re-attaches to.
 *
 * - A LazyBro that presents its client id re-attaches only to a row that is no
 *   longer live (revoked/removed: it disconnected and came back). A live row is
 *   never taken over, so a second holder of the invite cannot replace it.
 * - Without a matching client id, a row sharing the peer id is reclaimed only
 *   when it predates client ids (adopting it gains the id). A row that holds a
 *   client id is a different install: the request becomes a new friend.
 * - Requests without a client id (older clients) keep matching by peer id.
 * - Kind is sticky: a LazyBro (no remote URL) never matches a full LazyBackup
 *   row and vice versa, so the acceptor cannot change which kind a row is.
 */
async function findInviterPeerMatch(options: {
  mode: 'client' | 'host';
  clientIdHash: string | null;
  remotePeerId: string;
  remoteBaseUrl: string;
}): Promise<typeof peers.$inferSelect | null> {
  const wantLazybro = options.mode === 'client';
  const sameKind = (row: typeof peers.$inferSelect) => isLazybroPeer(row) === wantLazybro;

  if (options.clientIdHash) {
    const byClient = await db.query.peers.findFirst({
      where: eq(peers.remoteClientId, options.clientIdHash),
    });
    if (byClient) {
      return byClient.status !== 'active' && sameKind(byClient) ? byClient : null;
    }
  }

  if (options.remotePeerId) {
    const candidates = await db.query.peers.findMany({
      where: eq(peers.remotePeerId, options.remotePeerId),
    });
    // A row that already holds a client id is only ever reached through that id.
    // Without one, only a legacy row (no client id yet) can be adopted by peer id.
    const hit = candidates.find(
      (row) => sameKind(row) && (!options.clientIdHash || !row.remoteClientId)
    );
    if (hit) return hit;
  }

  if (options.remoteBaseUrl) {
    const byUrl = await db.query.peers.findFirst({
      where: eq(peers.remoteBaseUrl, options.remoteBaseUrl),
    });
    if (byUrl && sameKind(byUrl)) return byUrl;
  }
  return null;
}

function formatQuotaGb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100} GB`;
}

export async function renamePeer(peerId: string, name: string): Promise<PeerPublic> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Peer name is required');
  }
  if (trimmed.length > 80) {
    throw new Error('Peer name must be 80 characters or fewer');
  }
  const updated = await db
    .update(peers)
    .set({ name: trimmed, updatedAt: new Date() })
    .where(eq(peers.id, peerId))
    .returning();
  const row = updated[0];
  if (!row) {
    throw new Error('Peer not found');
  }
  return redactPeer(row);
}

async function dirBytes(dir: string): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirBytes(full);
    } else if (entry.isFile()) {
      total += (await fs.stat(full).catch(() => ({ size: 0 }))).size;
    }
  }
  return total;
}

export type RemovePeerResult = {
  removed: true;
  disabledBackups: number;
  /** Bytes deleted immediately (our staging/recall, and friend copies when not kept). */
  freedBytes: number;
  /** Friend's stored copies kept on disk (0 when none or deleted now). */
  keptBytes: number;
  /** When the kept copies are deleted; null when nothing is kept. */
  keptUntil: Date | null;
};

export type RemovePeerOptions = {
  /** Delete the friend's stored copies now instead of keeping them for the grace period. */
  deleteNow?: boolean;
};

/** Best-effort notice to a full-LB friend that we removed the pairing. */
const REMOTE_NOTIFY_TIMEOUT_MS = 5_000;

async function notifyRemoteDisconnect(remoteBaseUrl: string, token: string): Promise<boolean> {
  try {
    const url = `${remoteBaseUrl.replace(/\/+$/, '')}/api/peers/agent/disconnect`;
    const res = await pinnedFetch(url, peerUrlPolicy(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REMOTE_NOTIFY_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Delete the friend's stored copies and the peer row (no grace period). */
async function purgeRemovedRow(peerId: string): Promise<number> {
  const freed = await dirBytes(peerDataDir(peerId));
  await fs.rm(peerDataDir(peerId), { recursive: true, force: true }).catch(() => {});
  invalidatePeerUsage(peerId);
  await removePeerDedupCatalog(peerId);
  await db.delete(peerRecalls).where(eq(peerRecalls.peerId, peerId));
  await db.delete(peerDeletes).where(eq(peerDeletes.peerId, peerId));
  await db.delete(peerRunObjects).where(eq(peerRunObjects.peerId, peerId));
  await db
    .update(peerInvites)
    .set({ peerId: null })
    .where(eq(peerInvites.peerId, peerId));
  await db.delete(peers).where(eq(peers.id, peerId));
  return freed;
}

/**
 * Remove a paired peer from this host:
 * revoke it (stop dialing), disable backups that point to it, delete OUR
 * staging / recall data immediately, and keep the friend's stored copies
 * (`data` dir) for PEER_REMOVED_GRACE_MS unless `deleteNow` is set.
 * A kept friend stays as status `removed` (never authenticated, never synced).
 */
export async function removePeer(
  peerId: string,
  options: RemovePeerOptions = {}
): Promise<RemovePeerResult | null> {
  const peer = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!peer) return null;

  if (peer.status === 'removed') {
    // Already removed: only the explicit purge path changes anything.
    const kept = await dirBytes(peerDataDir(peerId));
    if (!options.deleteNow) {
      return {
        removed: true,
        disabledBackups: 0,
        freedBytes: 0,
        keptBytes: kept,
        keptUntil: peer.purgeAfter ?? null,
      };
    }
    const freed = await purgeRemovedRow(peerId);
    return { removed: true, disabledBackups: 0, freedBytes: freed, keptBytes: 0, keptUntil: null };
  }

  // Capture before revoking: revokePeer clears the outbound token.
  const outboundToken = peer.outboundToken;
  const remoteBaseUrl = peer.remoteBaseUrl.trim();
  if (remoteBaseUrl && outboundToken) {
    await notifyRemoteDisconnect(remoteBaseUrl, outboundToken);
  }
  if (peer.status === 'active') {
    await revokePeer(peerId);
  }

  const affectedConfigs = await db
    .select({ id: backupConfigs.id })
    .from(backupConfigs)
    .where(eq(backupConfigs.destinationPeerId, peerId));
  if (affectedConfigs.length > 0) {
    const { stopBackup } = await import('@/lib/scheduler');
    for (const config of affectedConfigs) {
      stopBackup(config.id);
    }
    await db
      .update(backupConfigs)
      .set({ enabled: false, updatedAt: new Date() })
      .where(eq(backupConfigs.destinationPeerId, peerId));
  }

  // Our own staging / recall / dedup catalog data is never kept: it can't be
  // served after removal.
  const dirs = [
    peerStagingDir(peerId),
    peerStagingTempDir(peerId),
    peerRecallDir(peerId),
    peerDedupDir(peerId),
  ];
  let freedBytes = 0;
  for (const dir of dirs) {
    freedBytes += await dirBytes(dir);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  // The friend's stored copies (`data`) are kept for the grace period when present.
  const storedBytes = await dirBytes(peerDataDir(peerId));
  const keepStored = !options.deleteNow && storedBytes > 0;
  if (!keepStored) {
    freedBytes += storedBytes;
    await fs.rm(peerDataDir(peerId), { recursive: true, force: true }).catch(() => {});
    invalidatePeerUsage(peerId);
  }

  // Artifacts of a removed peer can never be recalled again: mark their history
  // rows so restore fails with a clear reason instead of a missing-peer error.
  // Compare prefixes in JS: peer ids are nanoid (`_` is legal) and SQL LIKE
  // would treat `_`/`%` as wildcards, flagging another peer's rows too.
  const peerArtifactPrefix = `peer://${peerId}/`;
  const peerArtifacts = await db
    .select({ id: backupHistory.id, artifactPath: backupHistory.artifactPath })
    .from(backupHistory)
    .where(like(backupHistory.artifactPath, 'peer://%'));
  const removedHistoryIds = peerArtifacts
    .filter((row) => row.artifactPath?.startsWith(peerArtifactPrefix))
    .map((row) => row.id);
  if (removedHistoryIds.length > 0) {
    await db
      .update(backupHistory)
      .set({
        artifactRemoved: true,
        artifactRemovedReason:
          'This backup was stored on a bro that was removed from Bro Space',
        mailboxPending: false,
      })
      .where(inArray(backupHistory.id, removedHistoryIds));
  }

  await db.delete(peerRecalls).where(eq(peerRecalls.peerId, peerId));
  await db.delete(peerDeletes).where(eq(peerDeletes.peerId, peerId));
  await db.delete(peerRunObjects).where(eq(peerRunObjects.peerId, peerId));
  await db
    .update(peerInvites)
    .set({ peerId: null })
    .where(eq(peerInvites.peerId, peerId));

  if (keepStored) {
    const purgeAfter = new Date(Date.now() + PEER_REMOVED_GRACE_MS);
    await db
      .update(peers)
      .set({ status: 'removed', purgeAfter, outboundToken: null, updatedAt: new Date() })
      .where(eq(peers.id, peerId));
    return {
      removed: true,
      disabledBackups: affectedConfigs.length,
      freedBytes,
      keptBytes: storedBytes,
      keptUntil: purgeAfter,
    };
  }

  await db.delete(peers).where(eq(peers.id, peerId));
  return {
    removed: true,
    disabledBackups: affectedConfigs.length,
    freedBytes,
    keptBytes: 0,
    keptUntil: null,
  };
}

/** Removed friends whose stored copies are still kept (for the settings list). */
export async function listRemovedPeers(): Promise<PeerPublic[]> {
  const rows = await db.query.peers.findMany({ where: eq(peers.status, 'removed') });
  return rows.map((row) => redactPeer(row));
}

/**
 * Delete a removed friend's stored copies now. Returns null when `peerId` is
 * not a removed friend (so a stray id can never purge an active peer).
 */
export async function purgeRemovedPeer(
  peerId: string
): Promise<{ freedBytes: number } | null> {
  const row = await db.query.peers.findFirst({
    where: and(eq(peers.id, peerId), eq(peers.status, 'removed')),
  });
  if (!row) return null;
  return { freedBytes: await purgeRemovedRow(peerId) };
}

/**
 * Sweep: delete removed friends whose grace period ended. Cheap when nothing
 * is due (one indexed-by-status query). Returns how many friends were purged.
 */
export async function purgeExpiredRemovedPeers(now: number = Date.now()): Promise<number> {
  const due = await db.query.peers.findMany({
    where: and(eq(peers.status, 'removed'), lt(peers.purgeAfter, new Date(now))),
    columns: { id: true },
  });
  for (const row of due) {
    await purgeRemovedRow(row.id);
  }
  return due.length;
}

export async function createInvite(options: {
  label: string;
  quotaGb: number;
  localBaseUrl?: string;
  ttlHours?: number;
}): Promise<{ inviteCode: string; payload: InvitePayload; expiresAt: Date }> {
  const rawBase = (options.localBaseUrl || (await getInstanceBaseUrl()) || '').replace(/\/+$/, '');
  if (!rawBase) {
    throw new Error(
      'Set your Instance URL in Settings → Bro Space so your bro can reach you.'
    );
  }
  const baseUrl = assertPeerUrlOrThrow(rawBase);
  if (options.quotaGb < 1 || options.quotaGb > 100000) {
    throw new Error('Quota must be between 1 and 100000 GB');
  }

  const code = generateInviteCode();
  const secret = generateInviteSecret();
  const quotaBytes = gbToBytes(options.quotaGb);
  const expiresAt = new Date(Date.now() + (options.ttlHours ?? 72) * 3600 * 1000);
  const id = nanoid();

  await db.insert(peerInvites).values({
    id,
    code,
    secretHash: hashInviteSecret(secret),
    quotaBytes,
    localBaseUrl: baseUrl,
    label: options.label.trim() || 'LazyBackup',
    status: 'pending',
    expiresAt,
    createdAt: new Date(),
  });

  const payload: InvitePayload = {
    v: 1,
    u: baseUrl,
    c: code,
    s: secret,
    q: quotaBytes,
    n: options.label.trim() || 'LazyBackup',
  };

  return { inviteCode: encodeInvitePayload(payload), payload, expiresAt };
}

export async function cancelInvite(inviteId: string): Promise<void> {
  await db
    .update(peerInvites)
    .set({ status: 'cancelled' })
    .where(eq(peerInvites.id, inviteId));
}

export async function listInvites() {
  return db.query.peerInvites.findMany();
}

/**
 * Accept a pasted invite on this instance (another full LB).
 * Calls the inviter's pair endpoint to complete mutual trust.
 */
export async function acceptInvite(options: {
  inviteCode: string;
  localLabel: string;
  localBaseUrl?: string;
  /** client = LazyBro-style (no local URL); host = full LB with URL */
  mode?: 'client' | 'host';
}): Promise<PeerPublic> {
  const payload = decodeInvitePayload(options.inviteCode);
  const remoteRaw = (payload.u || '').replace(/\/+$/, '');

  const mode = options.mode || 'host';
  const ourBaseUrl =
    mode === 'client'
      ? ''
      : (options.localBaseUrl || (await getInstanceBaseUrl()) || '').replace(/\/+$/, '');
  if (mode === 'host' && !ourBaseUrl) {
    throw new Error('Set your Instance URL in Settings → Bro Space before accepting.');
  }
  if (mode === 'host') {
    assertPeerUrlOrThrow(ourBaseUrl);
  }

  await assertNotOwnInvite(payload, ourBaseUrl);

  const remoteCheck = await validatePeerUrlResolved(remoteRaw);
  if (!remoteCheck.ok) {
    throw new Error(
      `Cannot use the invite address ${remoteRaw || '(empty)'}: ${remoteCheck.error}. Check the address, use Tailscale, or set ALLOW_PRIVATE_PEER_URLS=true for a LAN address.`
    );
  }
  const remoteBase = remoteCheck.url.replace(/\/+$/, '');

  // Re-pairing the same remote instance must update its peer row (and keep the
  // existing peer id, staging data, and quota) instead of creating a duplicate.
  const existingBefore = await findExistingPeerForRemote({ remoteBaseUrl: remoteBase });
  const ourInbound = generatePeerToken();
  const ourPeerId = existingBefore?.id ?? nanoid();

  const pairUrl = `${remoteBase}/api/peers/pair`;
  let res: Response;
  try {
    res = await pinnedFetch(pairUrl, peerUrlPolicy(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: payload.c,
        secret: payload.s,
        acceptor: {
          peerId: ourPeerId,
          baseUrl: ourBaseUrl || undefined,
          mode,
          label: options.localLabel.trim() || 'LazyBackup',
          inboundToken: ourInbound.token,
          quotaBytes: payload.q,
        },
      }),
    });
  } catch {
    // Never surface raw socket errors (connect ECONNREFUSED, EAI_AGAIN, …).
    throw new Error(
      `Could not reach ${remoteBase}. Check the address, make sure the other instance is online, and use Tailscale or set ALLOW_PRIVATE_PEER_URLS=true if it is on your LAN.`
    );
  }

  if (!res.ok) {
    const err = await readCappedResponseJson(res, PEER_PAIR_RESPONSE_JSON_LIMIT).catch(
      () => ({})
    );
    throw new Error(
      (err as { error?: string }).error || `Pairing failed (${res.status})`
    );
  }

  const remote = (await readCappedResponseJson(
    res,
    PEER_PAIR_RESPONSE_JSON_LIMIT
  )) as {
    peerId: string;
    label: string;
    baseUrl: string;
    inboundToken: string;
    quotaBytes: number;
  };

  const storedRemoteUrl = (remote.baseUrl || payload.u).replace(/\/+$/, '');
  if (storedRemoteUrl) {
    assertPeerUrlOrThrow(storedRemoteUrl);
  }

  const existing =
    (await findExistingPeerForRemote({
      remotePeerId: remote.peerId,
      remoteBaseUrl: storedRemoteUrl,
    })) ?? existingBefore;
  const peerId = existing?.id ?? ourPeerId;
  const values = {
    name: remote.label || payload.n || 'Bro',
    remoteBaseUrl: storedRemoteUrl,
    remotePeerId: remote.peerId,
    outboundToken: remote.inboundToken,
    inboundToken: ourInbound.token,
    inboundTokenHash: ourInbound.hash,
    inboundTokenPrefix: ourInbound.prefix,
    pendingInboundToken: null,
    pendingInboundTokenHash: null,
    quotaBytes: payload.q,
    transport: 'mailbox' as const,
    status: 'active' as const,
    updatedAt: new Date(),
  };

  if (existing) {
    await db
      .update(peers)
      .set({ ...values, ...unverifiedStoredState() })
      .where(eq(peers.id, existing.id));
  } else {
    await db.insert(peers).values({
      id: peerId,
      ...values,
      usedBytes: 0,
      createdAt: new Date(),
    });
  }

  await fs.mkdir(peerDataDir(peerId), { recursive: true });
  invalidatePeerUsage(peerId);

  const row = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!row) throw new Error('Failed to create peer');
  return redactPeer(row);
}

/**
 * Atomically mark a pending invite accepted. Returns false if it was already consumed.
 */
export async function consumePendingInvite(
  inviteId: string,
  executor: Pick<typeof db, 'update'> = db
): Promise<boolean> {
  const claimed = await executor
    .update(peerInvites)
    .set({ status: 'accepted' })
    .where(and(eq(peerInvites.id, inviteId), eq(peerInvites.status, 'pending')))
    .returning({ id: peerInvites.id });
  return claimed.length > 0;
}

/**
 * Inviter side: validate invite + create peer from acceptor.
 */
export async function completePairFromAcceptor(body: {
  code: string;
  secret: string;
  acceptor: {
    peerId: string;
    baseUrl?: string;
    mode?: 'client' | 'host';
    label: string;
    inboundToken: string;
    quotaBytes: number;
    /** Stable LazyBro client id (base64url, 43 chars). Optional for older clients. */
    clientId?: string;
  };
}): Promise<{
  peerId: string;
  label: string;
  baseUrl: string;
  inboundToken: string;
  quotaBytes: number;
}> {
  const invite = await db.query.peerInvites.findFirst({
    where: and(eq(peerInvites.code, body.code), eq(peerInvites.status, 'pending')),
  });
  if (!invite) {
    throw new Error(PAIRING_FAILED_MESSAGE);
  }
  // Verify the secret before revealing anything about the invite state
  // (expired vs missing) so this endpoint is not an invite oracle.
  const presented = Buffer.from(hashInviteSecret(body.secret), 'utf8')
  const expected = Buffer.from(invite.secretHash, 'utf8')
  if (
    presented.length !== expected.length ||
    !timingSafeEqual(presented, expected)
  ) {
    throw new Error(PAIRING_FAILED_MESSAGE);
  }
  if (invite.expiresAt.getTime() < Date.now()) {
    await db
      .update(peerInvites)
      .set({ status: 'expired' })
      .where(eq(peerInvites.id, invite.id));
    throw new Error('Invite has expired. Ask your bro for a new one.');
  }
  if (body.acceptor.quotaBytes !== invite.quotaBytes) {
    // Secret already verified above, so it is safe to explain the mismatch.
    throw new Error(
      `Quota mismatch: the invite is for ${formatQuotaGb(invite.quotaBytes)} but the pairing request offered ${formatQuotaGb(body.acceptor.quotaBytes)}. Ask for a new invite.`
    );
  }

  const mode = body.acceptor.mode || 'host';
  const acceptorUrl = (body.acceptor.baseUrl || '').replace(/\/+$/, '');
  if (mode === 'host' && !acceptorUrl) {
    throw new Error('Acceptor baseUrl is required for host mode');
  }
  if (mode === 'host') {
    const urlCheck = await validatePeerUrlResolved(acceptorUrl);
    if (!urlCheck.ok) {
      throw new Error(
        `Cannot use the accepting instance address ${acceptorUrl}: ${urlCheck.error}. Use Tailscale or set ALLOW_PRIVATE_PEER_URLS=true for a LAN address.`
      );
    }
  }

  const ourInbound = generatePeerToken();
  const ourBase = invite.localBaseUrl;
  const storedAcceptorUrl = mode === 'client' ? '' : acceptorUrl;

  // Re-pairing a disconnected friend updates its row instead of creating a
  // duplicate (the acceptor may have rotated its token/keys). See
  // findInviterPeerMatch for when a row is matched.
  const clientIdHash = body.acceptor.clientId
    ? hashRemoteClientId(body.acceptor.clientId)
    : null;
  const existing = await findInviterPeerMatch({
    mode,
    clientIdHash,
    remotePeerId: body.acceptor.peerId,
    remoteBaseUrl: storedAcceptorUrl,
  });
  const ourPeerId = existing?.id ?? nanoid();
  const values = {
    name: body.acceptor.label || 'Bro',
    remoteBaseUrl: storedAcceptorUrl,
    remotePeerId: body.acceptor.peerId,
    // Only set when the friend sends one (stored as a hash); an old client keeps the stored value.
    ...(clientIdHash ? { remoteClientId: clientIdHash } : {}),
    outboundToken: body.acceptor.inboundToken,
    inboundToken: ourInbound.token,
    inboundTokenHash: ourInbound.hash,
    inboundTokenPrefix: ourInbound.prefix,
    pendingInboundToken: null,
    pendingInboundTokenHash: null,
    quotaBytes: invite.quotaBytes,
    transport: 'mailbox' as const,
    status: 'active' as const,
    updatedAt: new Date(),
  };

  await db.transaction(async (tx) => {
    const claimed = await consumePendingInvite(invite.id, tx);
    if (!claimed) {
      throw new Error(PAIRING_FAILED_MESSAGE);
    }

    if (existing) {
      await tx
        .update(peers)
        .set({ ...values, ...unverifiedStoredState() })
        .where(eq(peers.id, existing.id));
    } else {
      await tx.insert(peers).values({
        id: ourPeerId,
        ...values,
        usedBytes: 0,
        createdAt: new Date(),
      });
    }

    await tx
      .update(peerInvites)
      .set({ peerId: ourPeerId })
      .where(eq(peerInvites.id, invite.id));
  });

  await fs.mkdir(peerDataDir(ourPeerId), { recursive: true });
  invalidatePeerUsage(ourPeerId);

  return {
    peerId: ourPeerId,
    label: invite.label,
    baseUrl: ourBase,
    inboundToken: ourInbound.token,
    quotaBytes: invite.quotaBytes,
  };
}

export type PeerBearerAuth = {
  /** Peer row as read during authentication (pre-promotion for pending tokens). */
  peer: typeof peers.$inferSelect;
  /** Which inbound token the caller presented. */
  via: 'current' | 'pending';
};

/**
 * Authenticate a friend's `lbpeer_` bearer. Accepts the current inbound token
 * or a pending rotation token; presenting the pending token promotes it.
 */
export async function authenticatePeerBearer(
  authorizationHeader?: string | null
): Promise<PeerBearerAuth | null> {
  if (!authorizationHeader) return null;
  const m = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!m?.[1]) return null;
  const token = m[1].trim();
  if (!token.startsWith('lbpeer_')) return null;
  const hash = hashPeerToken(token);
  const row = await db.query.peers.findFirst({
    where: and(
      eq(peers.status, 'active'),
      or(eq(peers.inboundTokenHash, hash), eq(peers.pendingInboundTokenHash, hash))
    ),
  });
  if (!row) return null;
  if (row.inboundTokenHash === hash) {
    return { peer: row, via: 'current' };
  }

  // Pending token presented: promote it. The conditional update makes a
  // concurrent promotion of the same token apply only once.
  const pendingPlain = row.pendingInboundToken;
  const promoted = await db
    .update(peers)
    .set({
      inboundTokenHash: hash,
      inboundToken: pendingPlain,
      inboundTokenPrefix: pendingPlain
        ? pendingPlain.slice(0, 12) + '…'
        : row.inboundTokenPrefix,
      pendingInboundToken: null,
      pendingInboundTokenHash: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(peers.id, row.id),
        eq(peers.pendingInboundTokenHash, hash),
        eq(peers.status, 'active')
      )
    )
    .returning({ id: peers.id });
  if (promoted.length > 0) {
    return { peer: row, via: 'pending' };
  }

  // Lost a race: a concurrent request already promoted this token.
  const fresh = await db.query.peers.findFirst({
    where: and(
      eq(peers.id, row.id),
      eq(peers.inboundTokenHash, hash),
      eq(peers.status, 'active')
    ),
  });
  return fresh ? { peer: fresh, via: 'pending' } : null;
}

export async function verifyPeerBearer(
  authorizationHeader?: string | null
): Promise<typeof peers.$inferSelect | null> {
  const auth = await authenticatePeerBearer(authorizationHeader);
  return auth?.peer ?? null;
}

/**
 * Legacy pairs have no plaintext inbound token. Mint a replacement that the
 * friend learns via `rotateToken` on its next ping/work. Idempotent: a second
 * call while pending returns started=false and keeps the same token.
 */
export async function startInboundTokenRotation(
  peerId: string
): Promise<{ started: boolean }> {
  const next = generatePeerToken();
  const updated = await db
    .update(peers)
    .set({
      pendingInboundToken: next.token,
      pendingInboundTokenHash: next.hash,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(peers.id, peerId),
        eq(peers.status, 'active'),
        isNull(peers.pendingInboundTokenHash)
      )
    )
    .returning({ id: peers.id });
  return { started: updated.length > 0 };
}

/**
 * Extra response fields for a caller that authenticated with the CURRENT inbound
 * token while a rotation is pending. A caller that presented the pending token
 * was already promoted and needs no hint.
 */
export function rotationHintFor(auth: PeerBearerAuth): { rotateToken?: string } {
  if (auth.via === 'current' && auth.peer.pendingInboundToken) {
    return { rotateToken: auth.peer.pendingInboundToken };
  }
  return {};
}

export async function touchPeerSeen(peerId: string): Promise<void> {
  await db
    .update(peers)
    .set({ lastSeenAt: new Date(), lastActivityAt: new Date(), updatedAt: new Date() })
    .where(eq(peers.id, peerId));
}

export async function revokePeer(peerId: string): Promise<void> {
  await db
    .update(peers)
    .set({ status: 'revoked', updatedAt: new Date(), outboundToken: null })
    .where(eq(peers.id, peerId));
}

/**
 * The friend's app told us it disconnected (`POST /api/peers/agent/disconnect`).
 * Revoke the row and remember when; the friend's copies are not ours to delete.
 */
export async function markRemoteDisconnected(peerId: string): Promise<void> {
  const now = new Date();
  const [row] = await db
    .update(peers)
    .set({
      status: 'revoked',
      remoteDisconnectedAt: now,
      outboundToken: null,
      updatedAt: now,
      ...unverifiedStoredState(now),
    })
    .where(eq(peers.id, peerId))
    .returning({ remoteBaseUrl: peers.remoteBaseUrl });
  // LazyBro (no address of its own) deletes its copies as it disconnects. A full
  // LazyBackup may keep them, so its versions stay until it reports what it has.
  if (row && !row.remoteBaseUrl?.trim()) {
    await reconcileAfterClientDisconnect(peerId).catch((error) => {
      console.warn(
        `[peer] could not update stored versions of ${peerId} after the disconnect:`,
        error instanceof Error ? error.message : error
      );
    });
  }
}

/** Owner cap on what a friend may store here (GB → bytes); null restores the agreed quota. */
export async function setPeerStoreLimit(
  peerId: string,
  storeLimitGb: number | null
): Promise<PeerPublic | null> {
  const row = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!row) return null;
  const storeLimitBytes = storeLimitGb == null ? null : gbToBytes(storeLimitGb);
  const [updated] = await db
    .update(peers)
    .set({ storeLimitBytes, updatedAt: new Date() })
    .where(eq(peers.id, peerId))
    .returning();
  return updated ? redactPeer(updated) : null;
}

/** Owner switch: `false` makes the friend's uploads fail with 403 until re-enabled. */
export async function setPeerAcceptBackups(
  peerId: string,
  enabled: boolean
): Promise<PeerPublic | null> {
  const [updated] = await db
    .update(peers)
    .set({ acceptBackups: enabled, updatedAt: new Date() })
    .where(eq(peers.id, peerId))
    .returning();
  return updated ? redactPeer(updated) : null;
}

export async function findPeerRow(peerId: string): Promise<typeof peers.$inferSelect | null> {
  const row = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  return row ?? null;
}
