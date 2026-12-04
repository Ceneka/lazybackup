import fs from 'fs/promises';
import { readCappedJson } from '../json-limit';
import { safeRemoteFetch, type RemoteRequestInit } from '../remote';
import { streamResponseToFile } from '../stream';
import type { BroConfig } from '../config';
import { OwnError } from './errors';
import { folderPrefix, manifestKey, parseObjectKey, versionPrefix } from './layout';

/** Backoff for transient failures (network, 5xx, interrupted transfer). */
export const DEFAULT_RETRY_DELAYS_MS = [2_000, 8_000, 30_000, 30_000];
const ERROR_BODY_LIMIT = 64 * 1024;
const LIST_PAGE = 500;
const DELETE_BATCH = 500;

export type FetchLike = (url: string, init: RemoteRequestInit) => Promise<Response>;

export type StoreObject = { key: string; size: number; mtime: number };

export type StoreInfo = {
  usedBytes: number;
  quotaBytes: number;
  storeLimitBytes: number | null;
  acceptBackups: boolean | null;
};

export type HostStoreOptions = {
  getCfg: () => BroConfig;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
  /**
   * Called when the host rejects a bearer token (401). Receives the token that
   * was actually sent, which may already have been rotated in the config.
   */
  onAuthRejected?: (token: string) => void;
};

export type HostStore = ReturnType<typeof createHostStore>;

/** A reply and the bearer token that produced it. */
type Sent = { res: Response; token: string };

const defaultFetch: FetchLike = (url, init) => safeRemoteFetch(url, init);
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function notConnected(): OwnError {
  return new OwnError(
    'not_connected',
    "Not connected to your friend's LazyBackup. Reconnect to keep backing up."
  );
}

/**
 * Read a body into memory, stopping the moment it passes `maxBytes`. A host that
 * streams past its declared size is cut off at the cap, not buffered in full.
 */
export async function readBodyCapped(res: Response, maxBytes: number, tooLarge: string): Promise<Uint8Array> {
  const declared = res.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared.trim());
    if (!Number.isSafeInteger(length) || length > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new OwnError('damaged', tooLarge);
    }
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new OwnError('damaged', tooLarge);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function createHostStore(options: HostStoreOptions) {
  const fetchImpl = options.fetch ?? defaultFetch;
  const sleep = options.sleep ?? defaultSleep;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;

  function connection(): { base: string; token: string } {
    const cfg = options.getCfg();
    if (!cfg.hostBaseUrl || !cfg.outboundToken) throw notConnected();
    return { base: cfg.hostBaseUrl.replace(/\/+$/, ''), token: cfg.outboundToken };
  }

  async function send(
    method: string,
    apiPath: string,
    init: { body?: RequestInit['body']; headers?: Record<string, string> } = {}
  ): Promise<Sent> {
    const { base, token } = connection();
    try {
      const res = await fetchImpl(`${base}${apiPath}`, {
        method,
        headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
        body: init.body as RemoteRequestInit['body'],
      });
      return { res, token };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new OwnError('host_error', `Could not reach your friend's LazyBackup (${detail}). Will try again.`, {
        retryable: true,
      });
    }
  }

  /** Map a non-OK reply to a typed error. Consumes the body. */
  async function failure(res: Response, method: string, sentToken: string): Promise<OwnError> {
    const body = (await readCappedJson(res, ERROR_BODY_LIMIT).catch(() => ({}))) as {
      error?: unknown;
    };
    const hostMessage = typeof body.error === 'string' ? body.error.trim() : '';
    if (res.status === 401) {
      options.onAuthRejected?.(sentToken);
      return notConnected();
    }
    if (res.status === 403) {
      if (method === 'PUT') {
        return new OwnError('paused', 'Your friend paused backups. Try again later.');
      }
      return notConnected();
    }
    if (res.status >= 500) {
      return new OwnError('host_error', `Your friend's LazyBackup had an error (${res.status}). Will try again.`, {
        retryable: true,
      });
    }
    return new OwnError('rejected', hostMessage || `Your friend's LazyBackup refused the request (${res.status}).`);
  }

  /** Retry transient failures with the configured backoff. */
  async function withRetry<T>(work: (attempt: number) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await work(attempt);
      } catch (error) {
        const transient = error instanceof OwnError && error.retryable;
        if (!transient || attempt >= delays.length) throw error;
        await sleep(delays[attempt]!);
      }
    }
  }

  async function sameObjectExists(key: string, size: number): Promise<boolean> {
    const page = await list(key, { limit: 50 });
    return page.objects.some((object) => object.key === key && object.size === size);
  }

  /**
   * Upload one object. `createOnly` refuses to overwrite. The sha256 header makes
   * the host verify the bytes it received. A retry that finds our own object
   * already stored (the earlier reply was lost) counts as success.
   */
  async function put(input: {
    key: string;
    body: { path: string } | { bytes: Uint8Array };
    size: number;
    sha256: string;
    createOnly: boolean;
  }): Promise<{ size: number; usedBytes: number | null }> {
    const bodyFor = () => ('path' in input.body ? Bun.file(input.body.path) : input.body.bytes);
    return withRetry(async (attempt) => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(input.size),
        'X-Lazybro-Sha256': input.sha256,
      };
      if (input.createOnly) headers['X-Lazybro-Create-Only'] = '1';
      const { res, token } = await send('PUT', `/api/peers/store?key=${encodeURIComponent(input.key)}`, {
        headers,
        body: bodyFor() as RequestInit['body'],
      });
      if (res.ok) {
        const json = (await readCappedJson(res, ERROR_BODY_LIMIT).catch(() => ({}))) as {
          size?: number;
          usedBytes?: number;
        };
        return { size: json.size ?? input.size, usedBytes: typeof json.usedBytes === 'number' ? json.usedBytes : null };
      }
      if (res.status === 409 && input.createOnly && attempt > 0) {
        await res.body?.cancel().catch(() => {});
        if (await sameObjectExists(input.key, input.size)) {
          return { size: input.size, usedBytes: null };
        }
        throw new OwnError('conflict', 'Your friend\'s LazyBackup already has this part. Try the backup again.');
      }
      if (res.status === 409) {
        await res.body?.cancel().catch(() => {});
        throw new OwnError('conflict', 'Your friend\'s LazyBackup already has this part. Try the backup again.');
      }
      throw await failure(res, 'PUT', token);
    });
  }

  /** Download one object to a file, verifying size and digest. */
  async function getToFile(input: {
    key: string;
    destPath: string;
    size: number;
    sha256: string;
  }): Promise<void> {
    await withRetry(async () => {
      const { res, token } = await send('GET', `/api/peers/store?key=${encodeURIComponent(input.key)}`);
      if (!res.ok) throw await failure(res, 'GET', token);
      let result: { size: number; sha256: string };
      try {
        result = await streamResponseToFile({
          response: res,
          destPath: input.destPath,
          maxBytes: input.size,
          expectedBytes: input.size,
        });
      } catch (error) {
        if (error instanceof OwnError) throw error;
        throw new OwnError('host_error', 'The download from your friend\'s LazyBackup was interrupted. Will try again.', {
          retryable: true,
        });
      }
      if (result.sha256 !== input.sha256) {
        await fs.rm(input.destPath, { force: true }).catch(() => {});
        throw new OwnError('damaged', 'A part of this backup failed its checksum. Try an older version.');
      }
    });
  }

  /**
   * Small object read into memory (manifests). The body is read under a running
   * cap, so an oversized reply is cut off at `maxBytes` rather than buffered.
   */
  async function getBytes(key: string, maxBytes: number): Promise<Uint8Array> {
    return withRetry(async () => {
      const { res, token } = await send('GET', `/api/peers/store?key=${encodeURIComponent(key)}`);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        throw new OwnError('not_found', 'That backup version is no longer on your friend\'s LazyBackup.');
      }
      if (!res.ok) throw await failure(res, 'GET', token);
      return readBodyCapped(res, maxBytes, 'This backup index is too large to read.');
    });
  }

  async function list(
    prefix: string | null,
    opts: { cursor?: string | null; limit?: number; retry?: boolean } = {}
  ): Promise<{
    objects: StoreObject[];
    nextCursor: string | null;
    info: StoreInfo;
  }> {
    const params = new URLSearchParams();
    if (prefix) params.set('prefix', prefix);
    params.set('limit', String(opts.limit ?? LIST_PAGE));
    if (opts.cursor) params.set('cursor', opts.cursor);
    // `retry: false` answers once: a screen waiting on the host must not sit through the backoff.
    const run = opts.retry === false ? <T,>(work: (attempt: number) => Promise<T>) => work(0) : withRetry;
    return run(async () => {
      const { res, token } = await send('GET', `/api/peers/store?${params.toString()}`);
      if (!res.ok) throw await failure(res, 'GET', token);
      const json = (await readCappedJson(res, 8 * 1024 * 1024)) as Record<string, unknown>;
      const rawObjects = Array.isArray(json.objects) ? json.objects : [];
      const objects = rawObjects
        .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
        .map((row) => ({
          key: String(row.key ?? ''),
          size: Number(row.size ?? 0),
          mtime: Number(row.mtime ?? 0),
        }))
        .filter((row) => row.key);
      return {
        objects,
        nextCursor: typeof json.nextCursor === 'string' && json.nextCursor ? json.nextCursor : null,
        info: {
          usedBytes: Number(json.usedBytes ?? 0),
          quotaBytes: Number(json.quotaBytes ?? 0),
          storeLimitBytes: typeof json.storeLimitBytes === 'number' ? json.storeLimitBytes : null,
          acceptBackups: typeof json.acceptBackups === 'boolean' ? json.acceptBackups : null,
        },
      };
    });
  }

  /** Every object under a prefix, following pages. */
  async function listAll(prefix: string, opts: { retry?: boolean } = {}): Promise<StoreObject[]> {
    const out: StoreObject[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await list(prefix, { cursor, limit: LIST_PAGE, retry: opts.retry });
      out.push(...result.objects);
      if (!result.nextCursor) return out;
      cursor = result.nextCursor;
    }
    throw new OwnError('host_error', 'Your friend\'s LazyBackup listed too many objects.');
  }

  async function removeKeys(keys: string[]): Promise<number> {
    let deleted = 0;
    for (let i = 0; i < keys.length; i += DELETE_BATCH) {
      const batch = keys.slice(i, i + DELETE_BATCH);
      const count = await withRetry(async () => {
        const { res, token } = await send('POST', '/api/peers/store/delete', {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keys: batch }),
        });
        if (!res.ok) throw await failure(res, 'POST', token);
        const json = (await readCappedJson(res, ERROR_BODY_LIMIT).catch(() => ({}))) as { deleted?: number };
        return typeof json.deleted === 'number' ? json.deleted : batch.length;
      });
      deleted += count;
    }
    return deleted;
  }

  /** Remove one object. Returns false when it was already gone. */
  async function removeKey(key: string): Promise<boolean> {
    return withRetry(async () => {
      const { res, token } = await send('DELETE', `/api/peers/store?key=${encodeURIComponent(key)}`);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => {});
        return false;
      }
      if (!res.ok) throw await failure(res, 'DELETE', token);
      await res.body?.cancel().catch(() => {});
      return true;
    });
  }

  /**
   * Delete one version. The manifest goes first, so a half-deleted version
   * stops being restorable before any of its parts disappear.
   */
  async function removeVersion(folderId: string, versionId: string): Promise<number> {
    await removeKey(manifestKey(folderId, versionId));
    const rest = (await listAll(versionPrefix(folderId, versionId)))
      .map((object) => object.key)
      .filter((key) => key !== manifestKey(folderId, versionId));
    return removeKeys(rest);
  }

  /** Delete every object of a folder (all its versions). */
  async function removeFolder(folderId: string): Promise<number> {
    const keys = (await listAll(folderPrefix(folderId))).map((object) => object.key);
    const manifests = keys.filter((key) => parseObjectKey(key)?.kind === 'manifest');
    const others = keys.filter((key) => parseObjectKey(key)?.kind !== 'manifest');
    return (await removeKeys(manifests)) + (await removeKeys(others));
  }

  async function info(): Promise<StoreInfo> {
    return (await list(null, { limit: 1 })).info;
  }

  return {
    put,
    getToFile,
    getBytes,
    list,
    listAll,
    removeKeys,
    removeKey,
    removeVersion,
    removeFolder,
    info,
  };
}
