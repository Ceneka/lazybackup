import { and, eq, ne } from 'drizzle-orm';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import { purgeExpiredRemovedPeers } from './pairing';
import { APP_VERSION } from '@/lib/app-version';
import {
  PEER_CONTROL_JSON_LIMIT,
  readCappedResponseJson,
} from '@/lib/net/capped-json';
import { pinnedFetch, type PinnedRequestInit } from '@/lib/net/pinned-fetch';
import { peerUrlPolicy } from '@/lib/net/url-guard';
import {
  ingestPeerObjectUpload,
  listPeerObjects as listStoredPeerObjects,
  peerStorageBytes,
} from './storage';
import { planRecallChunks } from './recall-chunk';
import {
  assertDeclaredUploadSize,
  PEER_UPLOAD_HARD_CAP_BYTES,
} from './upload-limit';
import { parseRotatedToken } from './tokens';
import { SyncBackoff } from './sync-backoff';
import type { PeerRow } from './types';

const DEFAULT_INTERVAL_MS = 45_000;
/** Control-plane (ping/work/ack) calls must not hang a sync worker. */
const CONTROL_TIMEOUT_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
/** Peer IDs with a sync pass already running. */
const inFlight = new Set<string>();
/** A peer that keeps failing to answer is retried on a growing delay, not every pass. */
const peerBackoff = new SyncBackoff(DEFAULT_INTERVAL_MS);

function peerApi(baseUrl: string, apiPath: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const p = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  return `${base}${p}`;
}

async function peerFetch(
  peer: PeerRow,
  apiPath: string,
  init?: PinnedRequestInit
): Promise<Response> {
  if (!peer.outboundToken || !peer.remoteBaseUrl) {
    throw new Error('Peer missing outbound credentials');
  }
  return pinnedFetch(peerApi(peer.remoteBaseUrl, apiPath), peerUrlPolicy(), {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${peer.outboundToken}`,
    },
  });
}

/** C3 status report: what this instance stores for the peer + last sync error. */
async function sendPeerStatusReport(
  peer: PeerRow,
  report: {
    pendingPulls?: number;
    pendingRecalls?: number;
    lastSyncAt?: string | null;
    lastError?: string | null;
  }
): Promise<void> {
  try {
    const res = await peerFetch(peer, '/api/peers/agent/ping', {
      method: 'POST',
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usedBytes: await peerStorageBytes(peer.id),
        quotaBytes: peer.quotaBytes,
        pendingPulls: report.pendingPulls ?? 0,
        pendingRecalls: report.pendingRecalls ?? 0,
        lastSyncAt: report.lastSyncAt ?? null,
        lastError: report.lastError ?? null,
        appVersion: APP_VERSION,
      }),
    });
    if (!res.ok && res.status !== 404 && res.status !== 405) {
      console.warn(`[peer-sync] status report failed for ${peer.name}: ${res.status}`);
    }
  } catch (err) {
    console.warn(
      `[peer-sync] status report for ${peer.name}:`,
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * The friend host may rotate our outbound token (legacy pairs). Adopt a
 * well-formed `rotateToken` so later requests authenticate with it.
 */
async function adoptRotatedToken(peer: PeerRow, body: unknown): Promise<void> {
  const next = parseRotatedToken(body);
  if (!next || next === peer.outboundToken) return;
  await db
    .update(peers)
    .set({ outboundToken: next, updatedAt: new Date() })
    .where(eq(peers.id, peer.id));
  peer.outboundToken = next;
}

/**
 * Pull mailbox work from a remote LB peer (LB↔LB).
 * Skips LazyBro clients (empty remoteBaseUrl).
 */
export async function syncPeerOnce(peer: PeerRow): Promise<void> {
  await runPeerPass(peer);
}

/**
 * One mailbox pass. Resolves true when the peer could not be reached
 * (network error, timeout, 5xx), which feeds the per-peer backoff.
 */
async function runPeerPass(peer: PeerRow): Promise<boolean> {
  if (!peer.remoteBaseUrl?.trim() || !peer.outboundToken) return false;
  if (peer.status !== 'active') return false;
  if (peer.transport === 'direct') return false;

  // Cheap presence
  const pingRes = await peerFetch(peer, '/api/peers/agent/ping', {
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
  }).catch(() => null);
  if (pingRes?.ok) {
    const pingBody = await readCappedResponseJson(pingRes, PEER_CONTROL_JSON_LIMIT).catch(
      () => null
    );
    await adoptRotatedToken(peer, pingBody);
  }

  let workRes: Response;
  try {
    workRes = await peerFetch(peer, '/api/peers/agent/work', {
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[peer-sync] work failed for ${peer.name}: ${message}`);
    await sendPeerStatusReport(peer, { lastError: `Work failed: ${message}` });
    return true;
  }
  if (workRes.status === 401) {
    // The friend revoked/removed this pairing. Stop dialing and tell the truth
    // locally instead of showing the peer as "active, last seen …" forever.
    // A later invite + accept updates this same row back to active.
    const { revokePeer } = await import('./pairing');
    await revokePeer(peer.id);
    console.warn(
      `[peer-sync] ${peer.name} no longer accepts this pairing (401); marked revoked locally — re-pair to reconnect`
    );
    return false;
  }
  if (!workRes.ok) {
    console.warn(`[peer-sync] work failed for ${peer.name}: ${workRes.status}`);
    await sendPeerStatusReport(peer, { lastError: `Work failed (${workRes.status})` });
    return workRes.status >= 500;
  }

  const work = (await readCappedResponseJson(
    workRes,
    PEER_CONTROL_JSON_LIMIT
  )) as {
    pulls: Array<{ key: string; size: number }>;
    recalls: Array<{ id: string; objectKey: string }>;
    deletes?: Array<{ key: string }>;
    recallChunkMaxBytes?: number;
    rotateToken?: unknown;
    inventory?: boolean;
  };
  await adoptRotatedToken(peer, work);

  if (work.inventory === true) {
    await sendPeerInventory(peer);
  }

  let lastError: string | null = null;
  const recallChunkMax =
    Number.isSafeInteger(work.recallChunkMaxBytes) && (work.recallChunkMaxBytes ?? 0) > 0
      ? Number(work.recallChunkMaxBytes)
      : 0;

  for (const pull of work.pulls || []) {
    // A single bad/oversized staged object must not abort recalls (restores)
    // or retention deletes for the rest of this peer's mailbox.
    try {
      const getRes = await peerFetch(
        peer,
        `/api/peers/agent/pending?key=${encodeURIComponent(pull.key)}`
      );
      if (!getRes.ok) {
        console.warn(`[peer-sync] pending get failed ${pull.key}: ${getRes.status}`);
        lastError = `Pull ${pull.key}: HTTP ${getRes.status}`;
        continue;
      }
      const declaredBytes = assertDeclaredUploadSize({
        // Next.js strips Content-Length from streamed route responses (and
        // proxies may re-chunk), so fall back to the size the work list gave.
        // ingestPeerObjectUpload still rejects a body of any other length.
        contentLengthHeader: getRes.headers.get('content-length') ?? String(pull.size),
        quotaBytes: peer.quotaBytes,
      });
      if (declaredBytes !== pull.size) {
        throw new Error(
          `Pending object size mismatch for ${pull.key}: expected ${pull.size}, got ${declaredBytes}`
        );
      }
      const stored = await ingestPeerObjectUpload({
        peerId: peer.id,
        objectKey: pull.key,
        quotaBytes: peer.quotaBytes,
        declaredBytes,
        body: getRes.body,
      });
      const ackRes = await peerFetch(peer, '/api/peers/agent/ack', {
        method: 'POST',
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: pull.key,
          size: stored.size,
          sha256: stored.sha256,
        }),
      });
      if (!ackRes.ok) {
        console.warn(`[peer-sync] ack failed ${pull.key}: ${ackRes.status}`);
        lastError = `ACK ${pull.key}: HTTP ${ackRes.status}`;
      }
    } catch (err) {
      console.warn(
        `[peer-sync] pull ${pull.key} failed:`,
        err instanceof Error ? err.message : err
      );
      lastError = `Pull ${pull.key}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  for (const recall of work.recalls || []) {
    try {
      const { peerObjectPath } = await import('./storage');
      const localPath = peerObjectPath(peer.id, recall.objectKey);
      const stat = await fs.stat(localPath);
      if (stat.size > PEER_UPLOAD_HARD_CAP_BYTES) {
        throw new Error(`Recall exceeds maximum of ${PEER_UPLOAD_HARD_CAP_BYTES} bytes`);
      }

      if (recallChunkMax > 0 && stat.size > recallChunkMax) {
        const chunks = planRecallChunks(stat.size, recallChunkMax);
        if (chunks.length === 0) throw new Error('Recall artifact is empty');
        for (const chunk of chunks) {
          const putRes = await peerFetch(
            peer,
            `/api/peers/agent/recall/${recall.id}?chunk=${chunk.index}&chunks=${chunks.length}&total=${stat.size}`,
            {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(chunk.length),
              },
              body: createReadStream(localPath, {
                start: chunk.start,
                end: chunk.end - 1,
              }),
            }
          );
          if (!putRes.ok) {
            throw new Error(
              `chunk ${chunk.index + 1}/${chunks.length} failed (${putRes.status})`
            );
          }
        }
      } else {
        const putRes = await peerFetch(peer, `/api/peers/agent/recall/${recall.id}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(stat.size),
          },
          body: createReadStream(localPath),
        });
        if (!putRes.ok) {
          throw new Error(`upload failed (${putRes.status})`);
        }
      }
    } catch (err) {
      console.warn(
        `[peer-sync] recall ${recall.id} failed:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  const recallKeys = new Set((work.recalls || []).map((r) => r.objectKey));
  for (const del of work.deletes || []) {
    if (recallKeys.has(del.key)) continue;
    try {
      const { deletePeerObjectFile } = await import('./storage');
      await deletePeerObjectFile(peer.id, del.key);
      const ackRes = await peerFetch(peer, '/api/peers/agent/ack', {
        method: 'POST',
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: del.key,
          exists: false,
          size: 0,
        }),
      });
      if (!ackRes.ok) {
        console.warn(`[peer-sync] delete ack failed ${del.key}: ${ackRes.status}`);
      }
    } catch (err) {
      console.warn(
        `[peer-sync] delete ${del.key}:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  await sendPeerStatusReport(peer, {
    pendingPulls: 0,
    pendingRecalls: 0,
    lastSyncAt: new Date().toISOString(),
    lastError,
  });
  return false;
}

/**
 * Answer the host's inventory request: every object we store for this peer.
 * Failures are logged and retried on the next pass (the host keeps asking
 * until a report lands).
 */
async function sendPeerInventory(peer: PeerRow): Promise<void> {
  try {
    const stored = await listStoredPeerObjects(peer.id);
    const objects = stored.map((o) => ({
      key: o.key,
      size: o.size,
      mtime: Math.max(0, Date.parse(o.mtime) || 0),
    }));
    const res = await peerFetch(peer, '/api/peers/agent/inventory', {
      method: 'POST',
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objects }),
    });
    if (!res.ok) {
      console.warn(`[peer-sync] inventory report failed for ${peer.name}: ${res.status}`);
    }
  } catch (err) {
    console.warn(
      `[peer-sync] inventory report for ${peer.name}:`,
      err instanceof Error ? err.message : err
    );
  }
}

export async function runPeerSyncPass(): Promise<void> {
  // Grace-period sweep for removed friends (no-op when nothing is due).
  await purgeExpiredRemovedPeers().catch((err) => {
    console.warn('[peer-sync] grace sweep:', err instanceof Error ? err.message : err);
  });

  const rows = await db.query.peers.findMany({
    where: and(eq(peers.status, 'active'), ne(peers.remoteBaseUrl, '')),
  });
  const now = Date.now();

  // Each peer runs independently: a malicious or stalled peer must not stop
  // mailbox sync for everyone else (previously one hung HTTP call kept the
  // global `running` flag set forever).
  await Promise.allSettled(
    rows.map(async (peer) => {
      if (!peer.remoteBaseUrl?.trim()) return;
      if (!peerBackoff.isDue(peer.id, now)) return;
      if (inFlight.has(peer.id)) return;
      inFlight.add(peer.id);
      try {
        peerBackoff.record(peer.id, await runPeerPass(peer));
      } catch (err) {
        peerBackoff.record(peer.id, true);
        console.warn(
          `[peer-sync] ${peer.name}:`,
          err instanceof Error ? err.message : err
        );
      } finally {
        inFlight.delete(peer.id);
      }
    })
  );
}

export type SyncPeerNowResult = { ok: boolean; note?: string };

/**
 * "Sync now" from the Bro Space card: clears the peer's backoff and runs one
 * pass. LazyBro clients (no remote URL) dial in on their own, so this is a no-op
 * for them.
 */
export async function syncPeerNow(peerId: string): Promise<SyncPeerNowResult> {
  const peer = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!peer) throw new Error('Peer not found');
  if (!peer.remoteBaseUrl?.trim()) {
    return { ok: true, note: 'This friend’s LazyBro checks in on its own schedule.' };
  }
  if (peer.status !== 'active') {
    return { ok: false, note: 'Access is revoked. Re-pair to sync again.' };
  }
  if (peer.transport === 'direct') {
    return { ok: true, note: 'Direct connections sync without a mailbox pass.' };
  }
  peerBackoff.reset(peer.id);
  if (inFlight.has(peer.id)) {
    return { ok: true, note: 'A sync is already running.' };
  }
  inFlight.add(peer.id);
  try {
    const failed = await runPeerPass(peer);
    peerBackoff.record(peer.id, failed);
    return failed
      ? { ok: false, note: `Couldn’t reach ${peer.name} just now. Will keep trying.` }
      : { ok: true, note: `Synced with ${peer.name}.` };
  } finally {
    inFlight.delete(peer.id);
  }
}

export function startPeerSyncWorker(intervalMs = DEFAULT_INTERVAL_MS): void {
  if (timer) return;
  console.log(`Starting Bro Space mailbox sync worker (${intervalMs}ms)`);
  void runPeerSyncPass();
  timer = setInterval(() => {
    void runPeerSyncPass();
  }, intervalMs);
  // Avoid keeping process alive solely for this in tests
  if (typeof timer === 'object' && 'unref' in timer) {
    (timer as NodeJS.Timeout).unref();
  }
}
