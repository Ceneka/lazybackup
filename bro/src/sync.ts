import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import pkg from '../package.json';
import { objectsDir, saveConfig, type BroConfig } from './config';
import { assertDiskRoom } from './disk';
import {
  MAX_BRO_OBJECTS,
  getObject,
  listObjects,
  objectCount,
  objectFilePath,
  unlinkObject,
  upsertObject,
  usedBytes,
} from './db';
import { readCappedJson } from './json-limit';
import { syncDelayMs } from './backoff';
import { createSyncLoop } from './sync-schedule';
import { createSingleFlight } from './single-flight';
import { BRO_OBJECT_HARD_CAP_BYTES, streamResponseToFile } from './stream';
import { safeRemoteFetch, type RemoteRequestInit } from './remote';

export const PEER_CONTROL_JSON_LIMIT = 4 * 1024 * 1024;
/** Hosts that do not page the work list yet can send up to 20 000 objects at once. */
export const PEER_WORK_JSON_LIMIT = 32 * 1024 * 1024;
const CONTROL_TIMEOUT_MS = 30_000;
export const OBJECT_CHECK_BUDGET_MS = 60_000;
export const OBJECT_CHECK_BATCH_MAX = 100;
const OBJECT_CHECK_FLUSH_MS = 10_000;

export type SyncActivityKind =
  | 'idle'
  | 'checking'
  | 'verifying'
  | 'downloading'
  | 'uploading'
  | 'deleting';

/** What the loop is doing right now, for the status header. */
export type SyncActivity = {
  kind: SyncActivityKind;
  /** Object key for transfers and deletes. */
  key?: string;
  bytesDone?: number;
  bytesTotal?: number;
};

export type SyncStatus = {
  lastPingAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  hostReachable: boolean;
  /** The host said 401/403: the friend removed this connection. */
  authRevoked: boolean;
  /** Per-item failures (quota, bad ACK) need a human look, not a reconnect. */
  needsAttention: boolean;
  pendingPulls: number;
  pendingRecalls: number;
  usedBytes: number;
  quotaBytes: number;
  /** Passes in a row that failed to reach the host (network, timeout, 5xx). */
  consecutiveFailures: number;
  /** When the loop next runs on its own (ISO), null while a pass is running. */
  nextAttemptAt: string | null;
  activity: SyncActivity;
};

const IDLE_ACTIVITY: SyncActivity = { kind: 'idle' };

let status: SyncStatus = {
  lastPingAt: null,
  lastSyncAt: null,
  lastError: null,
  hostReachable: false,
  authRevoked: false,
  needsAttention: false,
  pendingPulls: 0,
  pendingRecalls: 0,
  usedBytes: 0,
  quotaBytes: 0,
  consecutiveFailures: 0,
  nextAttemptAt: null,
  activity: { ...IDLE_ACTIVITY },
};

/** Set by applyFailure during a pass: the host could not be reached. */
let passFailed = false;

/** Aborted on quit so an in-flight object hash stops reading the disk. */
const shutdownController = new AbortController();

export function abortSyncForShutdown(): void {
  shutdownController.abort();
}

export function getSyncStatus(cfg: BroConfig): SyncStatus {
  return {
    ...status,
    activity: { ...status.activity },
    usedBytes: usedBytes(cfg),
    quotaBytes: cfg.quotaBytes,
  };
}

/**
 * Run `work` with `activity` shown in the status. The previous activity is put
 * back in `finally`, so a failed transfer never leaves a stale "downloading".
 */
export async function withSyncActivity<T>(
  activity: SyncActivity,
  work: () => Promise<T>
): Promise<T> {
  const previous = status.activity;
  status.activity = { ...activity };
  try {
    return await work();
  } finally {
    status.activity = previous;
  }
}

/** Byte progress for the download in flight. Ignored when nothing is downloading. */
export function setSyncActivityProgress(bytesDone: number, bytesTotal: number): void {
  if (status.activity.kind !== 'downloading') return;
  status.activity = { ...status.activity, bytesDone, bytesTotal };
}

/** Back to idle: called when a pass ends, however it ended. */
export function resetSyncActivity(): void {
  status.activity = { ...IDLE_ACTIVITY };
}

export function mailboxDeletesToApply(
  deletes: Array<{ key: string }> | undefined,
  recallObjectKeys: Iterable<string>
): Array<{ key: string }> {
  const blocked = new Set(recallObjectKeys);
  return (deletes || []).filter((del) => !blocked.has(del.key));
}

/**
 * A recall upload is only done when the host accepted it. Returns an error message
 * for a failed response (parseable so the caller can surface it) or null on success.
 */
export function recallUploadFailure(
  response: { ok: boolean; status: number },
  bodyText: string
): string | null {
  if (response.ok) return null;
  let detail = bodyText.trim();
  if (detail) {
    try {
      const parsed = JSON.parse(detail) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        detail = parsed.error.trim();
      }
    } catch {
      /* keep raw text */
    }
  }
  const trimmed = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail;
  return `Recall upload failed (${response.status})${trimmed ? `: ${trimmed}` : ''}`;
}

export type RecallChunk = {
  index: number;
  start: number;
  end: number;
  length: number;
};

/** Keep the layout in sync with src/lib/peer/recall-chunk.ts on the host. */
export function planRecallChunks(totalBytes: number, chunkMax: number): RecallChunk[] {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new Error('Invalid recall size');
  }
  if (!Number.isSafeInteger(chunkMax) || chunkMax <= 0) {
    throw new Error('Invalid recall chunk size');
  }
  const chunks: RecallChunk[] = [];
  let index = 0;
  for (let start = 0; start < totalBytes; start += chunkMax) {
    const end = Math.min(totalBytes, start + chunkMax);
    chunks.push({ index, start, end, length: end - start });
    index += 1;
  }
  return chunks;
}

/** Upload a recall in fixed-size chunks so reverse proxies never see one huge body. */
export async function uploadRecallChunks(
  cfg: BroConfig,
  recallId: string,
  srcPath: string,
  totalBytes: number,
  chunkMax: number
): Promise<void> {
  const chunks = planRecallChunks(totalBytes, chunkMax);
  if (chunks.length === 0) throw new Error('Recall artifact is empty');
  for (const chunk of chunks) {
    const res = await hostFetch(
      cfg,
      `/api/peers/agent/recall/${recallId}?chunk=${chunk.index}&chunks=${chunks.length}&total=${totalBytes}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(chunk.length),
        },
        body: Bun.file(srcPath).slice(chunk.start, chunk.end),
      }
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        recallUploadFailure(res, detail) ??
          `Recall chunk ${chunk.index + 1}/${chunks.length} failed (${res.status})`
      );
    }
  }
}

function hostApi(cfg: BroConfig, apiPath: string): string {
  if (!cfg.hostBaseUrl) throw new Error('Not paired');
  const base = cfg.hostBaseUrl.replace(/\/+$/, '');
  const p = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  return `${base}${p}`;
}

async function hostFetch(
  cfg: BroConfig,
  apiPath: string,
  init?: RemoteRequestInit
): Promise<Response> {
  if (!cfg.outboundToken) throw new Error('Not paired');
  return safeRemoteFetch(hostApi(cfg, apiPath), {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${cfg.outboundToken}`,
    },
  });
}

export type ObjectCheck = {
  id: string;
  key: string;
  hash: boolean;
};

export type ObjectCheckResult = {
  id: string;
  key: string;
  exists: boolean;
  size?: number;
  sha256?: string;
  error?: string;
};

export type SyncPassOptions = {
  /** Test seam: time budget for host-requested object checks (default 60 s). */
  checkBudgetMs?: number;
  /** Test seam: clock for the check budget and batch flush timers. */
  now?: () => number;
  /** Abort object checks (shutdown or tests). */
  signal?: AbortSignal;
};

function shortFsError(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return name;
  return 'read failed';
}

async function sha256FileStreaming(filePath: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(
    createReadStream(filePath, { signal }),
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback();
      },
    })
  );
  return hash.digest('hex');
}

function parseObjectCheck(raw: unknown): ObjectCheck | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== 'string' || !row.id) return null;
  if (typeof row.key !== 'string' || !row.key) return null;
  return { id: row.id, key: row.key, hash: row.hash === true };
}

async function checkStoredObject(
  cfg: BroConfig,
  check: ObjectCheck,
  signal: AbortSignal
): Promise<ObjectCheckResult> {
  const base = { id: check.id, key: check.key };
  let filePath: string;
  try {
    filePath = objectFilePath(cfg, check.key);
  } catch {
    return { ...base, exists: false, error: 'Invalid object key' };
  }
  signal.throwIfAborted();
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // An unmounted disk is not lost data: only answer "missing" while the
      // storage folder itself is there.
      const rootExists = await fs.stat(objectsDir(cfg)).then(() => true, () => false);
      return rootExists
        ? { ...base, exists: false }
        : { ...base, exists: true, error: 'Storage folder not found' };
    }
    return { ...base, exists: true, error: shortFsError(error) };
  }
  if (!stat.isFile()) {
    return { ...base, exists: true, size: stat.size, error: 'Not a regular file' };
  }
  if (!check.hash) {
    return { ...base, exists: true, size: stat.size };
  }
  try {
    signal.throwIfAborted();
    let sha256 = await sha256FileStreaming(filePath, signal);
    // A pack is named after its hash: read it again before reporting a mismatch.
    const packId = /\/packs\/([0-9a-f]{64})\.pack$/.exec(check.key)?.[1];
    if (packId && sha256 !== packId) sha256 = await sha256FileStreaming(filePath, signal);
    return { ...base, exists: true, size: stat.size, sha256 };
  } catch (error) {
    if (signal.aborted) throw error;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ...base, exists: false };
    return { ...base, exists: true, size: stat.size, error: shortFsError(error) };
  }
}

async function sendObjectCheckResults(
  cfg: BroConfig,
  results: ObjectCheckResult[]
): Promise<boolean> {
  if (results.length === 0) return true;
  try {
    const res = await hostFetch(cfg, '/api/peers/agent/check', {
      method: 'POST',
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results }),
    });
    // Older hosts have no check endpoint: ignore silently.
    if (res.status === 404 || res.status === 405) return false;
    if (!res.ok) {
      console.warn(`[lazybro] object check report failed (${res.status})`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      '[lazybro] object check report:',
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

/**
 * Answer the host's on-disk object checks (verify). Runs last in a pass with a
 * time budget so transfers and recalls are never delayed; unfinished checks
 * stay with the host for the next pass. A reporting failure is best effort.
 */
async function runObjectChecks(
  cfg: BroConfig,
  checks: unknown,
  options: SyncPassOptions = {}
): Promise<void> {
  if (!Array.isArray(checks) || checks.length === 0) return;
  const budgetMs = options.checkBudgetMs ?? OBJECT_CHECK_BUDGET_MS;
  const now = options.now ?? Date.now;
  const signal = options.signal
    ? AbortSignal.any([shutdownController.signal, options.signal])
    : shutdownController.signal;
  if (signal.aborted) return;

  const startedAt = now();
  let lastFlushAt = startedAt;
  let processed = 0;
  let batch: ObjectCheckResult[] = [];
  const flush = async (): Promise<boolean> => {
    if (batch.length === 0) return true;
    const pending = batch;
    batch = [];
    lastFlushAt = now();
    return sendObjectCheckResults(cfg, pending);
  };

  for (const raw of checks) {
    if (signal.aborted) break;
    const check = parseObjectCheck(raw);
    if (!check) continue;
    // Always let the first check of a pass finish, even when it exceeds the
    // whole budget; otherwise a large object would never make progress.
    if (processed > 0 && now() - startedAt >= budgetMs) break;
    let result: ObjectCheckResult;
    try {
      result = await withSyncActivity({ kind: 'verifying', key: check.key }, () =>
        checkStoredObject(cfg, check, signal)
      );
    } catch (error) {
      if (signal.aborted) break;
      result = {
        id: check.id,
        key: check.key,
        exists: true,
        error: shortFsError(error),
      };
    }
    processed += 1;
    batch.push(result);
    if (batch.length >= OBJECT_CHECK_BATCH_MAX || now() - lastFlushAt >= OBJECT_CHECK_FLUSH_MS) {
      if (!(await flush())) break;
    }
  }
  if (batch.length > 0 && !signal.aborted) await flush();
}

/**
 * Report every object in the local index to the host. Best effort: the host
 * keeps asking (`inventory: true`) until a report lands, so a failure here is
 * retried on the next pass.
 */
async function sendInventory(cfg: BroConfig): Promise<void> {
  const objects = listObjects(cfg).map((o) => ({
    key: o.key,
    size: o.size,
    mtime: Math.max(0, Date.parse(o.mtime) || 0),
  }));
  await hostFetch(cfg, '/api/peers/agent/inventory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ objects }),
    signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
  }).catch(() => null);
}

export type ControlFailure = {
  hostReachable: boolean;
  authRevoked: boolean;
  needsAttention: boolean;
  lastError: string;
};

const AUTH_REVOKED_MESSAGE =
  'Your friend removed this connection. Ask them for a new invite.';

/**
 * Classify a non-OK ping/work response.
 * - 401/403 = the friend revoked the pair, not a network problem.
 * - 5xx = host unreachable/broken (retried on the backoff schedule, see syncDelayMs).
 * - other 4xx = reachable but this client needs attention.
 */
export function classifyControlResponse(
  operation: 'ping' | 'work' | 'report',
  statusCode: number
): ControlFailure {
  const label =
    operation === 'ping' ? 'Ping' : operation === 'work' ? 'Work' : 'Status report';
  if (statusCode === 401 || statusCode === 403) {
    return {
      hostReachable: true,
      authRevoked: true,
      needsAttention: false,
      lastError: AUTH_REVOKED_MESSAGE,
    };
  }
  if (statusCode >= 500) {
    return {
      hostReachable: false,
      authRevoked: false,
      needsAttention: false,
      lastError: `${label} failed (${statusCode})`,
    };
  }
  return {
    hostReachable: true,
    authRevoked: false,
    needsAttention: true,
    lastError: `${label} failed (${statusCode})`,
  };
}

export function classifyTransportFailure(
  operation: 'ping' | 'work' | 'report',
  error: unknown
): ControlFailure {
  const label =
    operation === 'ping' ? 'Ping' : operation === 'work' ? 'Work' : 'Status report';
  const message = error instanceof Error ? error.message : String(error);
  return {
    hostReachable: false,
    authRevoked: false,
    needsAttention: false,
    lastError: `${label} failed: ${message}`,
  };
}

/** Per-item failures (quota, corrupt pull, bad ACK) are not connectivity issues. */
export function summarizeItemErrors(errors: string[]): {
  needsAttention: boolean;
  lastError: string | null;
} {
  if (errors.length === 0) return { needsAttention: false, lastError: null };
  const text = errors.join('; ');
  return {
    needsAttention: true,
    lastError: text.length > 500 ? `${text.slice(0, 500)}…` : text,
  };
}

const ROTATED_PEER_TOKEN = /^lbpeer_[0-9a-f]{64}$/;

/**
 * The host may offer a replacement bearer while it rotates our inbound token
 * (legacy pairs). Returns it only when it is well-formed.
 */
export function parseRotatedToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = (body as { rotateToken?: unknown }).rotateToken;
  if (typeof value !== 'string' || !ROTATED_PEER_TOKEN.test(value)) return null;
  return value;
}

/**
 * Host store numbers from a ping or work reply (storeLimitBytes, acceptBackups,
 * storedBytes). Saved only when something changed, so a 45 s loop does not
 * rewrite config.json every pass.
 */
export function applyHostStoreFields(cfg: BroConfig, body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const row = body as Record<string, unknown>;
  const limit =
    typeof row.storeLimitBytes === 'number' && Number.isSafeInteger(row.storeLimitBytes) && row.storeLimitBytes >= 0
      ? row.storeLimitBytes
      : cfg.hostStoreLimitBytes;
  const accept = typeof row.acceptBackups === 'boolean' ? row.acceptBackups : cfg.hostAcceptBackups;
  const stored =
    typeof row.storedBytes === 'number' && Number.isSafeInteger(row.storedBytes) && row.storedBytes >= 0
      ? row.storedBytes
      : cfg.hostStoredBytes;
  if (limit === cfg.hostStoreLimitBytes && accept === cfg.hostAcceptBackups && stored === cfg.hostStoredBytes) {
    return false;
  }
  cfg.hostStoreLimitBytes = limit;
  cfg.hostAcceptBackups = accept;
  cfg.hostStoredBytes = stored;
  try {
    saveConfig(cfg);
  } catch (err) {
    console.warn(
      '[lazybro] could not persist host store numbers:',
      err instanceof Error ? err.message : String(err)
    );
  }
  return true;
}

/** Adopt a host-offered token: used for later requests and persisted to config. */
export function applyRotatedToken(cfg: BroConfig, body: unknown): boolean {
  const next = parseRotatedToken(body);
  if (!next || next === cfg.outboundToken) return false;
  cfg.outboundToken = next;
  try {
    saveConfig(cfg);
  } catch (err) {
    // The host already promoted the token; keep using it this session.
    console.warn(
      '[lazybro] could not persist rotated token:',
      err instanceof Error ? err.message : String(err)
    );
  }
  return true;
}

function applyFailure(next: ControlFailure): void {
  if (!next.hostReachable && !next.authRevoked) passFailed = true;
  status.hostReachable = next.hostReachable;
  status.authRevoked = next.authRevoked;
  status.needsAttention = next.needsAttention;
  status.lastError = next.lastError;
}

async function assertQuota(
  cfg: BroConfig,
  additional: number,
  replacingKey?: string
): Promise<void> {
  const count = objectCount(cfg);
  const replacing = replacingKey ? getObject(cfg, replacingKey) : null;
  if (count - (replacing ? 1 : 0) >= MAX_BRO_OBJECTS) {
    throw new Error(
      `Object limit reached (${MAX_BRO_OBJECTS}); delete old objects before pulling more`
    );
  }
  // A re-pull (lost ACK, restart) replaces the existing object of the same key,
  // so only the net growth counts against the quota.
  const used = Math.max(0, usedBytes(cfg) - (replacing?.size ?? 0));
  if (cfg.quotaBytes > 0 && used + additional > cfg.quotaBytes) {
    throw new Error(
      `Quota exceeded: need ${additional} bytes, used ${used} of ${cfg.quotaBytes}`
    );
  }
}

/**
 * One sync pass: ping, pull staged objects, fulfill recalls.
 * Serialized via createSingleFlight at the bottom of this file so timer ticks
 * cannot overlap and double-write partial downloads.
 */
async function sendStatusReport(cfg: BroConfig): Promise<void> {
  try {
    const res = await hostFetch(cfg, '/api/peers/agent/ping', {
      method: 'POST',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usedBytes: usedBytes(cfg),
        quotaBytes: cfg.quotaBytes,
        pendingPulls: status.pendingPulls,
        pendingRecalls: status.pendingRecalls,
        lastSyncAt: status.lastSyncAt,
        lastError: status.lastError,
        appVersion: pkg.version,
        features: ['object-check'],
      }),
    });
    if (res.status === 401 || res.status === 403) {
      applyFailure(classifyControlResponse('report', res.status));
    } else if (!res.ok && res.status !== 404 && res.status !== 405) {
      // Older hosts have no POST report; anything else is worth a log line
      // but must not turn a successful sync into "host unreachable".
      console.warn(`[lazybro] status report failed (${res.status})`);
    }
  } catch (err) {
    console.warn(
      '[lazybro] status report:',
      err instanceof Error ? err.message : String(err)
    );
  }
}

async function runSyncOnce(cfg: BroConfig, options?: SyncPassOptions): Promise<SyncStatus> {
  passFailed = false;
  try {
    await runSyncPass(cfg, options);
  } finally {
    // Unpaired passes report no failure, so this also resets the backoff.
    status.consecutiveFailures = passFailed ? status.consecutiveFailures + 1 : 0;
    resetSyncActivity();
  }
  return getSyncStatus(cfg);
}

async function runSyncPass(cfg: BroConfig, options?: SyncPassOptions): Promise<SyncStatus> {
  if (!cfg.hostBaseUrl || !cfg.outboundToken) {
    status.hostReachable = false;
    status.authRevoked = false;
    status.needsAttention = false;
    status.lastError = null;
    return getSyncStatus(cfg);
  }

  status.authRevoked = false;
  status.needsAttention = false;
  status.activity = { kind: 'checking' };

  try {
    const ping = await hostFetch(cfg, '/api/peers/agent/ping', {
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    }).catch((err) => {
      applyFailure(classifyTransportFailure('ping', err));
      return null;
    });
    if (!ping) return getSyncStatus(cfg);
    if (!ping.ok) {
      applyFailure(classifyControlResponse('ping', ping.status));
      return getSyncStatus(cfg);
    }
    status.hostReachable = true;
    status.lastPingAt = new Date().toISOString();
    status.lastError = null;
    const pingBody = await readCappedJson(ping, PEER_CONTROL_JSON_LIMIT).catch(() => null);
    applyRotatedToken(cfg, pingBody);
    applyHostStoreFields(cfg, pingBody);

    const workRes = await hostFetch(cfg, '/api/peers/agent/work', {
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    }).catch((err) => {
      applyFailure(classifyTransportFailure('work', err));
      return null;
    });
    if (!workRes) return getSyncStatus(cfg);
    if (!workRes.ok) {
      applyFailure(classifyControlResponse('work', workRes.status));
      await sendStatusReport(cfg);
      return getSyncStatus(cfg);
    }

    const work = (await readCappedJson(workRes, PEER_WORK_JSON_LIMIT)) as {
      pulls: Array<{ key: string; size: number }>;
      recalls: Array<{ id: string; objectKey: string }>;
      deletes?: Array<{ key: string }>;
      recallChunkMaxBytes?: number;
      rotateToken?: unknown;
      inventory?: boolean;
      checks?: ObjectCheck[];
    };
    applyRotatedToken(cfg, work);
    applyHostStoreFields(cfg, work);

    // Host asked what we hold: answer before the pass does any transfers.
    if (work.inventory === true) {
      await sendInventory(cfg);
    }

    // Hosts that advertise a chunk size accept large recalls in pieces; older
    // hosts only take a single body (capped by their own proxy/middleware).
    const recallChunkMax =
      Number.isSafeInteger(work.recallChunkMaxBytes) && (work.recallChunkMaxBytes ?? 0) > 0
        ? Number(work.recallChunkMaxBytes)
        : 0;

    status.pendingPulls = work.pulls?.length || 0;
    status.pendingRecalls = work.recalls?.length || 0;

    // Failures are per item: one oversized/corrupt object must not block
    // recalls (restores) or retention deletes for the rest of the pass.
    const errors: string[] = [];
    let pullFailures = 0;

    for (const pull of work.pulls || []) {
      try {
        const downloaded = await withSyncActivity(
          { kind: 'downloading', key: pull.key, bytesDone: 0, bytesTotal: pull.size },
          async () => {
            const getRes = await hostFetch(
              cfg,
              `/api/peers/agent/pending?key=${encodeURIComponent(pull.key)}`
            );
            if (!getRes.ok) {
              if (getRes.status === 401 || getRes.status === 403) {
                status.authRevoked = true;
              }
              return { failed: getRes.status } as const;
            }
            await assertQuota(cfg, pull.size, pull.key);
            await assertDiskRoom({ dir: objectsDir(cfg), neededBytes: pull.size });
            const dest = objectFilePath(cfg, pull.key);
            const stored = await streamResponseToFile({
              response: getRes,
              destPath: dest,
              maxBytes: Math.min(BRO_OBJECT_HARD_CAP_BYTES, cfg.quotaBytes),
              expectedBytes: pull.size,
              onProgress: setSyncActivityProgress,
            });
            return stored;
          }
        );
        if ('failed' in downloaded) {
          pullFailures += 1;
          errors.push(`Pull ${pull.key}: HTTP ${downloaded.failed}`);
          continue;
        }
        upsertObject(cfg, pull.key, downloaded.size, new Date().toISOString());
        const ackRes = await hostFetch(cfg, '/api/peers/agent/ack', {
          method: 'POST',
          signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: pull.key,
            size: downloaded.size,
            sha256: downloaded.sha256,
          }),
        });
        if (!ackRes.ok) {
          if (ackRes.status === 401 || ackRes.status === 403) {
            status.authRevoked = true;
          }
          pullFailures += 1;
          errors.push(`ACK ${pull.key}: HTTP ${ackRes.status}`);
        }
      } catch (err) {
        pullFailures += 1;
        errors.push(
          `Pull ${pull.key}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    let remainingRecalls = work.recalls?.length || 0;
    for (const recall of work.recalls || []) {
      try {
        const src = objectFilePath(cfg, recall.objectKey);
        const stat = await fs.stat(src);
        if (stat.size > BRO_OBJECT_HARD_CAP_BYTES) {
          throw new Error(`Recall exceeds maximum of ${BRO_OBJECT_HARD_CAP_BYTES} bytes`);
        }
        await withSyncActivity({ kind: 'uploading', key: recall.objectKey }, async () => {
          if (recallChunkMax > 0 && stat.size > recallChunkMax) {
            await uploadRecallChunks(cfg, recall.id, src, stat.size, recallChunkMax);
            return;
          }
          const putRes = await hostFetch(cfg, `/api/peers/agent/recall/${recall.id}`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(stat.size),
            },
            body: Bun.file(src),
          });
          if (!putRes.ok) {
            const detail = await putRes.text().catch(() => '');
            throw new Error(
              recallUploadFailure(putRes, detail) ??
                `Recall upload failed (${putRes.status})`
            );
          }
        });
        remainingRecalls -= 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`Recall ${recall.id}: ${message}`);
        console.warn(`[lazybro] recall ${recall.id}:`, message);
      }
    }

    const recallKeys = new Set((work.recalls || []).map((r) => r.objectKey));
    for (const del of mailboxDeletesToApply(work.deletes, recallKeys)) {
      try {
        await withSyncActivity({ kind: 'deleting', key: del.key }, async () => {
          await unlinkObject(cfg, del.key);
          const delRes = await hostFetch(cfg, '/api/peers/agent/ack', {
            method: 'POST',
            signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              key: del.key,
              exists: false,
              size: 0,
            }),
          });
          if (!delRes.ok) {
            errors.push(`Delete ACK ${del.key}: HTTP ${delRes.status}`);
          }
        });
      } catch (err) {
        console.warn(
          `[lazybro] delete ${del.key}:`,
          err instanceof Error ? err.message : err
        );
      }
    }

    status.lastSyncAt = new Date().toISOString();
    status.pendingPulls = pullFailures;
    status.pendingRecalls = remainingRecalls;
    // Keep hostReachable true: the host answered, individual items failed.
    const itemSummary = summarizeItemErrors(errors);
    status.needsAttention = itemSummary.needsAttention;
    status.lastError = itemSummary.lastError;

    await sendStatusReport(cfg);

    // Host-requested integrity checks go last so transfers and recalls are
    // never delayed; a check or reporting failure is best effort.
    try {
      await runObjectChecks(cfg, work.checks, options);
    } catch (err) {
      console.warn(
        '[lazybro] object checks:',
        err instanceof Error ? err.message : String(err)
      );
    }
  } catch (err) {
    // Reached but unexpected (bad work JSON, etc.): retryable, not offline.
    passFailed = true;
    status.hostReachable = true;
    status.needsAttention = true;
    status.lastError = err instanceof Error ? err.message : String(err);
  }

  return getSyncStatus(cfg);
}

/** Serialized sync pass (one at a time; overlapping ticks reuse the run). */
export const syncOnce = createSingleFlight(runSyncOnce);

let syncLoop: { wake(): Promise<void> } | null = null;

/**
 * Sync pass on a backoff-aware timer: normal interval while healthy, doubling
 * per failed pass (capped) while the host is unreachable.
 */
export function startSyncLoop(_cfg: BroConfig, getCfg: () => BroConfig): void {
  const baseMs = () => Math.max(10_000, getCfg().pollIntervalMs);
  syncLoop = createSyncLoop({
    run: async () => {
      await syncOnce(getCfg());
    },
    delayMs: () => syncDelayMs(baseMs(), status.consecutiveFailures),
    onSchedule: (atMs) => {
      status.nextAttemptAt = atMs === null ? null : new Date(atMs).toISOString();
    },
    onError: (err) => console.warn('[lazybro] sync loop:', err instanceof Error ? err.message : err),
  });
  void syncLoop.wake();
}

/**
 * "Retry now": clear the backoff and run a pass immediately. The pass goes
 * through the loop, so it never overlaps a pass that is already running.
 */
export function requestSyncNow(): void {
  status.consecutiveFailures = 0;
  if (syncLoop) void syncLoop.wake();
}
