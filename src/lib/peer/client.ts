import fs from 'fs/promises';
import {
  PEER_CONTROL_JSON_LIMIT,
  readCappedResponseJson,
} from '@/lib/net/capped-json';
import { pinnedFetch, type PinnedRequestInit } from '@/lib/net/pinned-fetch';
import { createThrottledReadStream } from '@/lib/net/throttle';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import { peerUrlPolicy } from '@/lib/net/url-guard';
import { writeCappedResponseToFile } from './capped-body';
import { PEER_UPLOAD_HARD_CAP_BYTES } from './upload-limit';
import type { PeerRow } from './types';

const PEER_ERROR_JSON_LIMIT = 64 * 1024;

async function readPeerError(response: Response): Promise<{ error?: string }> {
  return (await readCappedResponseJson(response, PEER_ERROR_JSON_LIMIT).catch(
    () => ({})
  )) as { error?: string };
}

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
  if (!peer.outboundToken) {
    throw new Error(`Peer "${peer.name}" has no outbound token; re-pair to continue`);
  }
  if (peer.status !== 'active') {
    throw new Error(`Peer "${peer.name}" is not active`);
  }
  const res = await pinnedFetch(peerApi(peer.remoteBaseUrl, apiPath), peerUrlPolicy(), {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${peer.outboundToken}`,
    },
  });
  return res;
}

function storeUrl(objectKey: string): string {
  return `/api/peers/store?key=${encodeURIComponent(objectKey)}`;
}

export async function uploadPeerObject(
  peer: PeerRow,
  objectKey: string,
  localFilePath: string,
  options?: {
    /** Expected SHA-256 (hex); sent as X-Lazybro-Sha256 for the peer to verify. */
    sha256Hex?: string | null;
    bandwidthLimitKbps?: number | null;
    /** Abort the upload (run cancelled). */
    signal?: AbortSignal;
  }
): Promise<{ size: number; sha256?: string; checksumVerified: boolean }> {
  const stat = await fs.stat(localFilePath);
  const maxBytes = Math.min(PEER_UPLOAD_HARD_CAP_BYTES, peer.quotaBytes);
  if (stat.size > maxBytes) {
    throw new Error(`Peer upload exceeds maximum of ${maxBytes} bytes`);
  }
  const expected = options?.sha256Hex?.trim().toLowerCase() || null;
  options?.signal?.throwIfAborted();
  const body = createThrottledReadStream(
    localFilePath,
    options?.bandwidthLimitKbps != null
      ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
      : null
  );
  const res = await peerFetch(peer, storeUrl(objectKey), {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(stat.size),
      ...(expected ? { 'X-Lazybro-Sha256': expected } : {}),
    },
    body,
    signal: options?.signal,
  });
  if (!res.ok) {
    const err = await readPeerError(res);
    throw new Error(
      err.error || `Peer upload failed (${res.status}) for ${peer.name}`
    );
  }
  const json = (await readCappedResponseJson(res, PEER_ERROR_JSON_LIMIT).catch(
    () => ({})
  )) as { size?: unknown; sha256?: unknown };
  const size = typeof json.size === 'number' ? json.size : stat.size;
  if (size !== stat.size) {
    throw new Error(
      `Peer upload verification failed for ${peer.name}: expected ${stat.size} bytes, the peer stored ${size}`
    );
  }
  const sha256 = typeof json.sha256 === 'string' ? json.sha256.toLowerCase() : undefined;
  if (expected && sha256 && sha256 !== expected) {
    throw new Error(
      `Peer upload verification failed for ${peer.name}: SHA-256 mismatch`
    );
  }
  return { size, sha256, checksumVerified: Boolean(expected && sha256 === expected) };
}

export async function deletePeerObject(
  peer: PeerRow,
  objectKey: string
): Promise<void> {
  const res = await peerFetch(peer, storeUrl(objectKey), {
    method: 'DELETE',
  });
  if (res.ok || res.status === 404) return;
  const err = await readPeerError(res);
  throw new Error(
    err.error || `Peer delete failed (${res.status}) for ${peer.name}`
  );
}

export async function downloadPeerObject(
  peer: PeerRow,
  objectKey: string,
  localFilePath: string,
  options?: { signal?: AbortSignal }
): Promise<void> {
  const res = await peerFetch(peer, storeUrl(objectKey), {
    method: 'GET',
    signal: options?.signal,
  });
  if (!res.ok) {
    const err = await readPeerError(res);
    throw new Error(
      err.error || `Peer download failed (${res.status}) for ${peer.name}`
    );
  }
  await writeCappedResponseToFile({
    response: res,
    destPath: localFilePath,
    maxBytes: PEER_UPLOAD_HARD_CAP_BYTES,
  });
}

export class PeerObjectCheckUnsupportedError extends Error {
  readonly status = 404;
  constructor(peerName: string) {
    super(
      `Your friend's LazyBackup instance (${peerName}) does not support integrity checks yet. Ask them to update their instance.`
    );
    this.name = 'PeerObjectCheckUnsupportedError';
  }
}

export type PeerStoreCheckResult = {
  key: string;
  exists: boolean;
  size?: number;
  sha256?: string;
  error?: string;
};

/**
 * Direct transport: ask the friend to inspect objects in its store namespace
 * synchronously. Missing endpoint (404/405) means the friend's instance is
 * older; surfaces a clear unsupported error.
 */
export async function checkPeerStoreObjects(
  peer: PeerRow,
  keys: readonly string[],
  hash: boolean,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<PeerStoreCheckResult[]> {
  const timeout = AbortSignal.timeout(options?.timeoutMs ?? (hash ? 120_000 : 30_000));
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const res = await peerFetch(peer, '/api/peers/store/check', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keys, hash }),
  });
  if (res.status === 404 || res.status === 405) {
    throw new PeerObjectCheckUnsupportedError(peer.name);
  }
  if (!res.ok) {
    const err = await readPeerError(res);
    throw new Error(
      err.error || `Peer check failed (${res.status}) for ${peer.name}`
    );
  }
  const json = (await readCappedResponseJson(res, PEER_CONTROL_JSON_LIMIT)) as {
    results?: unknown;
  };
  const byKey = new Map<string, PeerStoreCheckResult>();
  if (Array.isArray(json.results)) {
    for (const raw of json.results) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const row = raw as Record<string, unknown>;
      if (typeof row.key !== 'string' || typeof row.exists !== 'boolean') continue;
      const result: PeerStoreCheckResult = { key: row.key, exists: row.exists };
      if (typeof row.size === 'number' && Number.isFinite(row.size) && row.size >= 0) {
        result.size = Math.floor(row.size);
      }
      if (typeof row.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(row.sha256)) {
        result.sha256 = row.sha256.toLowerCase();
      }
      if (typeof row.error === 'string' && row.error.trim()) {
        result.error = row.error.slice(0, 500);
      }
      byKey.set(result.key, result);
    }
  }
  return keys.map(
    (key) =>
      byKey.get(key) ?? {
        key,
        exists: false,
        error: 'No check result was returned for this object',
      }
  );
}

/** Direct transport: list what the remote peer stores for us (GET /api/peers/store). */
export async function listPeerObjects(
  peer: PeerRow
): Promise<Array<{ key: string; size: number; mtime: string }>> {
  const res = await peerFetch(peer, '/api/peers/store', { method: 'GET' });
  if (!res.ok) {
    const err = await readPeerError(res);
    throw new Error(
      err.error || `Peer inventory failed (${res.status}) for ${peer.name}`
    );
  }
  const json = (await readCappedResponseJson(res, PEER_CONTROL_JSON_LIMIT)) as {
    objects?: unknown;
  };
  if (!Array.isArray(json.objects)) return [];
  return json.objects.filter(
    (o): o is { key: string; size: number; mtime: string } =>
      !!o &&
      typeof (o as { key?: unknown }).key === 'string' &&
      typeof (o as { size?: unknown }).size === 'number' &&
      typeof (o as { mtime?: unknown }).mtime === 'string'
  );
}
