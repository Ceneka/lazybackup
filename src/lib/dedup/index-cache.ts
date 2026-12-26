/**
 * Local cache of remote chunk-store pack indexes (`index/<packId>.idx[.age]`).
 *
 * Every landing, GC/repack and restore plan needs every pack index. On S3 and
 * SSH destinations that used to mean one GET per pack per operation. Index
 * files are effectively immutable by name (a pack id is the pack's sha256, an
 * index is written once with its pack, repack writes new packs + indexes and
 * deletes the old ones), so this decorator keeps a byte-for-byte copy of each
 * index (ciphertext stays ciphertext for `.idx.age`) under
 *
 *   `<instanceDataDir>/cache/dedup-index/<configId>/<sha256(destination identity)>/`
 *
 * (`DEDUP_INDEX_CACHE_DIR` overrides the root, `DEDUP_INDEX_CACHE=off`
 * disables it). A cache file is named `<indexName>~<size>~<token>` where
 * `token` hashes the listed ETag (S3) and mtime, so a hit requires the cached
 * entry to match the *current* listing exactly; anything else is a miss and is
 * re-read from the store. Write-through copies (`putIndex`) are stored as
 * `<indexName>~<size>~put` and adopted on the next read when the listed size
 * matches. Every cache I/O failure is a miss, never an error.
 *
 * Packs and raw manifest reads pass through unchanged: pack listings stay
 * fresh, so a stale/corrupt cached index can never make a chunk look present
 * when its pack is missing (`packById` checks in land/GC/materialize).
 * Callers parse indexes through {@link readIndexDecoded}, which drops a cached
 * entry that fails to parse/decrypt and re-reads it from the store once.
 *
 * Manifests: chunk GC reads every retained manifest after every run only to
 * collect its chunk ids. `readManifestLiveChunkIds` keeps those ids (binary,
 * `manifest-cache.ts` format, checksummed) under `<cache dir>/manifests/`,
 * named `<sha256(relPath)[:40]>~<size>~<token(ETag|mtime|inode)>`, validated
 * against the manifest listing taken by `listManifests`/`listManifestInfos`
 * and pruned after it. A missing, stale or corrupt entry is a store read.
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { expandLocalPath, instanceDataDir } from '@/lib/backup/local-paths';
import { MAX_MANIFEST_BYTES } from './manifest';
import {
  MANIFEST_CACHE_SUBDIR,
  MAX_MANIFEST_CACHE_ENTRY_BYTES,
  decodeManifestCacheEntry,
  manifestCacheEntryFromBytes,
  manifestCacheStem,
  writeManifestCacheEntryFile,
  type ManifestCacheEntry,
} from './manifest-cache';
import { MAX_INDEX_BYTES, isSafeIndexName } from './pack-index';
import {
  readFileBounded,
  type ChunkStore,
  type ManifestLiveChunkIds,
  type StoreObjectInfo,
} from './store';
import type { PackRange } from './pack-index';

export const DEDUP_INDEX_CACHE_ENV = 'DEDUP_INDEX_CACHE';
export const DEDUP_INDEX_CACHE_DIR_ENV = 'DEDUP_INDEX_CACHE_DIR';
/** Touched on every use of a destination cache dir; the janitor ages dirs by it. */
export const INDEX_CACHE_MARKER = '.last-used';
/** Destination cache dirs unused for longer than this are removed by the janitor. */
export const INDEX_CACHE_MAX_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const TEMP_PREFIX = '.tmp-';
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const PUT_TOKEN = 'put';

export type DedupIndexCacheIdentity =
  | {
      kind: 's3';
      endpoint: string;
      region?: string | null;
      bucket: string;
      /** Chunk-store base prefix (the destination base, not a version folder). */
      prefix: string;
    }
  | {
      kind: 'ssh';
      serverId: string;
      host: string;
      port: number;
      /** Chunk-store base path on the server. */
      basePath: string;
    };

export type IndexCacheStats = {
  /** Indexes in the last listing. */
  listed: number;
  /** readIndex calls served from the cache. */
  cached: number;
  /** readIndex calls read from the store. */
  downloaded: number;
  /** Cache entries removed because the listing no longer has them (or a stale variant). */
  pruned: number;
  /** Cached entries that failed to parse/decrypt and were re-read from the store. */
  healed: number;
  /** Manifest reads from the store (raw `readManifest` and cache misses) and their bytes. */
  manifestReads: number;
  manifestBytes: number;
  /** Manifests in the last manifest listing. */
  manifestListed: number;
  /** `readManifestLiveChunkIds` calls served from the cache, and those manifests' sizes. */
  manifestCached: number;
  manifestCachedBytes: number;
  /** Manifest cache entries removed after a listing (gone, changed or invalid). */
  manifestPruned: number;
  /** Corrupt manifest cache entries dropped and re-read from the store. */
  manifestHealed: number;
};

function isDisabledValue(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return ['off', '0', 'false', 'no', 'disabled', 'disable'].includes(value);
}

export function isDedupIndexCacheDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDisabledValue(env[DEDUP_INDEX_CACHE_ENV]);
}

/**
 * The cache root: `DEDUP_INDEX_CACHE_DIR`, else `<instanceDataDir>/cache/dedup-index`,
 * or null when there is no file DB / data dir. Ignores `DEDUP_INDEX_CACHE=off`
 * so cleanup (config delete, janitor) still finds old entries.
 */
export function dedupIndexCacheRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[DEDUP_INDEX_CACHE_DIR_ENV]?.trim();
  if (raw) return expandLocalPath(raw);
  const dataDir = instanceDataDir();
  return dataDir ? path.join(dataDir, 'cache', 'dedup-index') : null;
}

function assertCacheConfigId(configId: string): string {
  if (
    !configId ||
    configId === '.' ||
    configId === '..' ||
    configId.startsWith('.') ||
    /[\0/\\]/.test(configId)
  ) {
    throw new Error(`Invalid backup config id for dedup index cache: ${JSON.stringify(configId)}`);
  }
  return configId;
}

function normalizePosixBase(value: string): string {
  const segments = value.split('/').filter((segment) => segment && segment !== '.');
  return segments.join('/');
}

/** Stable string for a destination; hashed into the cache dir name. */
export function indexCacheIdentityString(identity: DedupIndexCacheIdentity): string {
  if (identity.kind === 's3') {
    const endpoint = identity.endpoint.trim().replace(/\/+$/, '').toLowerCase();
    const region = (identity.region ?? '').trim().toLowerCase();
    return ['s3', endpoint, region, identity.bucket.trim(), normalizePosixBase(identity.prefix)].join('\n');
  }
  const base = `/${normalizePosixBase(identity.basePath)}`;
  return [
    'ssh',
    identity.serverId,
    identity.host.trim().toLowerCase(),
    String(identity.port),
    base,
  ].join('\n');
}

export function indexCacheIdentityHash(identity: DedupIndexCacheIdentity): string {
  return createHash('sha256').update(indexCacheIdentityString(identity), 'utf8').digest('hex');
}

/** Remove every cached index of a deleted backup config. */
export async function removeDedupIndexCache(
  configId: string,
  options: { rootDir?: string | null } = {}
): Promise<boolean> {
  const root =
    options.rootDir !== undefined
      ? options.rootDir === null
        ? null
        : expandLocalPath(options.rootDir)
      : dedupIndexCacheRootFromEnv();
  if (!root) return false;
  await fs.rm(path.join(root, assertCacheConfigId(configId)), {
    recursive: true,
    force: true,
  });
  return true;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function cacheToken(info: StoreObjectInfo): string {
  // The inode suffix only exists on SSH manifest listings, so index tokens
  // (and therefore existing index cache entries) are unchanged.
  const inode = info.inode !== undefined ? `|${info.inode}` : '';
  return createHash('sha256')
    .update(`${info.etag ?? ''}|${Math.round(info.mtimeMs)}${inode}`, 'utf8')
    .digest('hex')
    .slice(0, 20);
}

function parseCacheFileName(
  fileName: string
): { name: string; size: number; token: string } | null {
  const parts = fileName.split('~');
  if (parts.length !== 3) return null;
  const [name, sizeText, token] = parts as [string, string, string];
  if (!isSafeIndexName(name) || !/^\d+$/.test(sizeText) || !token) return null;
  return { name, size: Number(sizeText), token };
}

function parseManifestCacheFileName(
  fileName: string
): { stem: string; size: number; token: string } | null {
  const parts = fileName.split('~');
  if (parts.length !== 3) return null;
  const [stem, sizeText, token] = parts as [string, string, string];
  if (!/^[0-9a-f]{40}$/.test(stem) || !/^\d+$/.test(sizeText) || !/^[0-9a-f]{20}$/.test(token)) {
    return null;
  }
  return { stem, size: Number(sizeText), token };
}

/** A listed manifest whose entry can be validated (real size, within caps). */
function isCacheableManifestInfo(info: StoreObjectInfo | undefined): info is StoreObjectInfo {
  return Boolean(info && info.size > 0 && info.size <= MAX_MANIFEST_BYTES);
}

/** True when `info` can be validated by the cache (real size and within caps). */
function isCacheableInfo(info: StoreObjectInfo | undefined): info is StoreObjectInfo {
  // SSH hosts without `stat -c` list size 0 / mtime now: never cacheable.
  return Boolean(info && info.size > 0 && info.size <= MAX_INDEX_BYTES);
}

export type IndexCachedChunkStoreOptions = {
  /** Backup config id that owns this cache (scopes cleanup). */
  configId?: string | null;
  identity: DedupIndexCacheIdentity;
  /** Root override (tests); undefined uses the env / instance data dir, null disables. */
  rootDir?: string | null;
  env?: NodeJS.ProcessEnv;
};

export class IndexCachedChunkStore implements ChunkStore {
  readonly inner: ChunkStore;
  /** Cache directory for this config + destination, or null when caching is off. */
  readonly cacheDir: string | null;
  /** Why the cache is off (log line), when it is. */
  readonly disabledReason: string | null;
  private listed: Map<string, StoreObjectInfo> | null = null;
  private manifestListed: Map<string, StoreObjectInfo> | null = null;
  private manifestDirReady: Promise<boolean> | null = null;
  private readonly servedFromCache = new Set<string>();
  private dirReady: Promise<boolean> | null = null;
  private readonly stats: IndexCacheStats = {
    listed: 0,
    cached: 0,
    downloaded: 0,
    pruned: 0,
    healed: 0,
    manifestReads: 0,
    manifestBytes: 0,
    manifestListed: 0,
    manifestCached: 0,
    manifestCachedBytes: 0,
    manifestPruned: 0,
    manifestHealed: 0,
  };

  constructor(inner: ChunkStore, options: IndexCachedChunkStoreOptions) {
    this.inner = inner;
    const env = options.env ?? process.env;
    let cacheDir: string | null = null;
    let disabledReason: string | null = null;
    if (isDedupIndexCacheDisabled(env)) {
      disabledReason = `disabled (${DEDUP_INDEX_CACHE_ENV}=off)`;
    } else if (!options.configId) {
      disabledReason = 'unavailable (no backup config id)';
    } else {
      const root =
        options.rootDir !== undefined
          ? options.rootDir === null
            ? null
            : expandLocalPath(options.rootDir)
          : dedupIndexCacheRootFromEnv(env);
      if (!root) {
        disabledReason = 'unavailable (no instance data directory)';
      } else {
        try {
          cacheDir = path.join(
            root,
            assertCacheConfigId(options.configId),
            indexCacheIdentityHash(options.identity)
          );
        } catch (error) {
          disabledReason = `unavailable (${error instanceof Error ? error.message : String(error)})`;
        }
      }
    }
    this.cacheDir = cacheDir;
    this.disabledReason = disabledReason;
  }

  get label(): string {
    return this.inner.label;
  }

  get filterDeletablePackIds() {
    return this.inner.filterDeletablePackIds?.bind(this.inner);
  }

  get filterDeletableIndexNames() {
    return this.inner.filterDeletableIndexNames?.bind(this.inner);
  }

  indexCacheStats(): IndexCacheStats {
    return { ...this.stats };
  }

  /** One log line, e.g. `Index cache: 812 indexes (809 cached, 3 downloaded, 2 pruned)`. */
  indexCacheLogLine(): string {
    if (!this.cacheDir) return `Index cache: ${this.disabledReason ?? 'disabled'}`;
    const s = this.stats;
    const extra = s.healed > 0 ? `, ${s.healed} re-read after a bad cached copy` : '';
    return `Index cache: ${s.listed} indexes (${s.cached} cached, ${s.downloaded} downloaded, ${s.pruned} pruned${extra})`;
  }

  private ensureDir(): Promise<boolean> {
    if (!this.cacheDir) return Promise.resolve(false);
    if (!this.dirReady) {
      const dir = this.cacheDir;
      this.dirReady = (async () => {
        try {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          const marker = path.join(dir, INDEX_CACHE_MARKER);
          const now = new Date();
          try {
            await fs.utimes(marker, now, now);
          } catch (error) {
            if (!isMissing(error)) throw error;
            await fs.writeFile(marker, '', { mode: 0o600 });
          }
          return true;
        } catch (error) {
          console.warn(
            `Dedup index cache: cannot use ${dir}: ${error instanceof Error ? error.message : String(error)}`
          );
          return false;
        }
      })();
    }
    return this.dirReady;
  }

  private async readCacheFile(fileName: string, expectedSize: number): Promise<Uint8Array | null> {
    if (!this.cacheDir) return null;
    const fullPath = path.join(this.cacheDir, fileName);
    try {
      const bytes = await readFileBounded(fullPath, MAX_INDEX_BYTES, `Cached chunk index ${fileName}`);
      if (bytes.byteLength === expectedSize) return bytes;
      await fs.unlink(fullPath).catch(() => {});
      return null;
    } catch {
      return null;
    }
  }

  private async writeCacheFile(fileName: string, bytes: Uint8Array): Promise<void> {
    if (!this.cacheDir || !(await this.ensureDir())) return;
    const finalPath = path.join(this.cacheDir, fileName);
    const tempPath = path.join(
      this.cacheDir,
      `${TEMP_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`
    );
    try {
      await fs.writeFile(tempPath, bytes, { mode: 0o600, flag: 'wx' });
      await fs.rename(tempPath, finalPath);
    } catch {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  private async removeCachedVariants(names: ReadonlySet<string>): Promise<void> {
    if (!this.cacheDir || names.size === 0) return;
    let entries: string[];
    try {
      entries = await fs.readdir(this.cacheDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const parsed = parseCacheFileName(entry);
      if (!parsed || !names.has(parsed.name)) continue;
      await fs.unlink(path.join(this.cacheDir, entry)).catch(() => {});
    }
  }

  /** Drop entries the complete listing no longer has, stale variants and old temps. */
  private async prune(listed: Map<string, StoreObjectInfo>): Promise<void> {
    if (!this.cacheDir) return;
    let entries: string[];
    try {
      entries = await fs.readdir(this.cacheDir);
    } catch {
      return;
    }
    const now = Date.now();
    for (const entry of entries) {
      if (entry === INDEX_CACHE_MARKER || entry === MANIFEST_CACHE_SUBDIR) continue;
      const fullPath = path.join(this.cacheDir, entry);
      if (entry.startsWith(TEMP_PREFIX)) {
        try {
          const stat = await fs.stat(fullPath);
          if (now - stat.mtimeMs >= TEMP_MAX_AGE_MS) await fs.unlink(fullPath);
        } catch {
          // Gone or unreadable: nothing to do.
        }
        continue;
      }
      const parsed = parseCacheFileName(entry);
      let stale = false;
      if (!parsed) {
        stale = true;
      } else {
        const info = listed.get(parsed.name);
        if (!info) {
          stale = true;
        } else if (parsed.size !== info.size) {
          stale = true;
        } else if (parsed.token !== PUT_TOKEN && parsed.token !== cacheToken(info)) {
          stale = true;
        }
      }
      if (!stale) continue;
      try {
        await fs.unlink(fullPath);
        this.stats.pruned += 1;
      } catch {
        // Concurrent prune / read: a later miss re-reads it.
      }
    }
  }

  listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    return this.inner.listPacks(signal);
  }

  async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    // A listing error propagates before any prune: never prune on a failure.
    const list = await this.inner.listIndexes(signal);
    const listed = new Map(list.map((info) => [info.name, info]));
    // The log line describes the index scan of this operation: landing lists
    // again before the manifest, and that count would include its own packs.
    if (!this.listed) this.stats.listed = list.length;
    this.listed = listed;
    if (this.cacheDir && (await this.ensureDir())) {
      signal?.throwIfAborted();
      await this.prune(listed);
    }
    return list;
  }

  putPack(packId: string, localFilePath: string, signal?: AbortSignal): Promise<void> {
    return this.inner.putPack(packId, localFilePath, signal);
  }

  async putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    await this.inner.putIndex(name, bytes, signal);
    if (!this.cacheDir || bytes.byteLength === 0 || bytes.byteLength > MAX_INDEX_BYTES) return;
    await this.writeCacheFile(`${name}~${bytes.byteLength}~${PUT_TOKEN}`, bytes);
  }

  async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const info = this.listed?.get(name);
    if (!this.cacheDir || !isCacheableInfo(info) || !(await this.ensureDir())) {
      this.servedFromCache.delete(name);
      const bytes = await this.inner.readIndex(name, signal);
      this.stats.downloaded += 1;
      return bytes;
    }
    const exactName = `${name}~${info.size}~${cacheToken(info)}`;
    const cached = await this.readCacheFile(exactName, info.size);
    if (cached) {
      this.servedFromCache.add(name);
      this.stats.cached += 1;
      return cached;
    }
    // A write-through copy from putIndex: adopt it now that the listing
    // confirmed the object's size (and gave us its ETag/mtime).
    const putName = `${name}~${info.size}~${PUT_TOKEN}`;
    const pending = await this.readCacheFile(putName, info.size);
    if (pending) {
      await fs
        .rename(path.join(this.cacheDir, putName), path.join(this.cacheDir, exactName))
        .catch(() => {});
      this.servedFromCache.add(name);
      this.stats.cached += 1;
      return pending;
    }
    this.servedFromCache.delete(name);
    const bytes = await this.inner.readIndex(name, signal);
    this.stats.downloaded += 1;
    if (bytes.byteLength === info.size) {
      await this.writeCacheFile(exactName, bytes);
    }
    return bytes;
  }

  /**
   * Drop the cached copy of `name` when the last read was served from the
   * cache. Returns true when the caller should re-read it from the store.
   */
  async evictCachedIndex(name: string): Promise<boolean> {
    if (!this.servedFromCache.has(name)) return false;
    this.servedFromCache.delete(name);
    this.stats.healed += 1;
    await this.removeCachedVariants(new Set([name]));
    return true;
  }

  readPackRanges(
    packId: string,
    ranges: readonly PackRange[],
    signal?: AbortSignal
  ): Promise<Uint8Array[]> {
    return this.inner.readPackRanges(packId, ranges, signal);
  }

  deletePacks(packIds: string[], signal?: AbortSignal): Promise<void> {
    return this.inner.deletePacks(packIds, signal);
  }

  async deleteIndexes(names: string[], signal?: AbortSignal): Promise<void> {
    await this.inner.deleteIndexes(names, signal);
    const set = new Set(names);
    for (const name of set) {
      this.servedFromCache.delete(name);
      this.listed?.delete(name);
    }
    await this.removeCachedVariants(set);
  }

  putManifest(relPath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    return this.inner.putManifest(relPath, bytes, signal);
  }

  async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = await this.inner.readManifest(relPath, signal);
    this.stats.manifestReads += 1;
    this.stats.manifestBytes += bytes.byteLength;
    return bytes;
  }

  async listManifests(signal?: AbortSignal): Promise<string[]> {
    if (!this.cacheDir || !this.inner.listManifestInfos) {
      return this.inner.listManifests(signal);
    }
    return (await this.listManifestInfos(signal)).map((info) => info.name);
  }

  /** Manifest listing with object info; remembered for cache hits, then prunes the cache. */
  async listManifestInfos(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    // A listing error propagates before any prune: never prune on a failure.
    const list = this.inner.listManifestInfos
      ? await this.inner.listManifestInfos(signal)
      : (await this.inner.listManifests(signal)).map((name) => ({
          name,
          size: 0,
          mtimeMs: Date.now(),
        }));
    const listed = new Map(list.map((info) => [info.name, info]));
    this.manifestListed = listed;
    this.stats.manifestListed = list.length;
    if (this.cacheDir && (await this.ensureManifestDir())) {
      signal?.throwIfAborted();
      await this.pruneManifests(listed);
    }
    return list;
  }

  /**
   * The chunk ids one manifest keeps alive. Served from the local entry when
   * it matches the last manifest listing (rel path, size, ETag/mtime/inode)
   * and passes its checksum; otherwise the manifest is read from the store,
   * parsed exactly like chunk GC always did, and the entry (re)written.
   */
  async readManifestLiveChunkIds(
    relPath: string,
    signal?: AbortSignal
  ): Promise<ManifestLiveChunkIds> {
    signal?.throwIfAborted();
    const info = this.manifestListed?.get(relPath);
    const fileName = isCacheableManifestInfo(info)
      ? `${manifestCacheStem(relPath)}~${info.size}~${cacheToken(info)}`
      : null;
    const dir = this.manifestCacheDir();
    const usable = Boolean(dir && fileName && info && (await this.ensureManifestDir()));
    if (usable) {
      const entry = await this.readManifestEntry(dir!, fileName!, relPath, info!.size);
      if (entry) {
        this.stats.manifestCached += 1;
        this.stats.manifestCachedBytes += entry.manifestSize;
        return { manifestSize: entry.manifestSize, ids: entry.ids, parsedBytes: 0 };
      }
    }
    const bytes = await this.inner.readManifest(relPath, signal);
    this.stats.manifestReads += 1;
    this.stats.manifestBytes += bytes.byteLength;
    const entry = manifestCacheEntryFromBytes(relPath, bytes);
    if (usable && bytes.byteLength === info!.size) {
      await this.writeManifestEntry(dir!, fileName!, entry);
    }
    return { manifestSize: entry.manifestSize, ids: entry.ids, parsedBytes: bytes.byteLength };
  }

  private manifestCacheDir(): string | null {
    return this.cacheDir ? path.join(this.cacheDir, MANIFEST_CACHE_SUBDIR) : null;
  }

  private ensureManifestDir(): Promise<boolean> {
    const dir = this.manifestCacheDir();
    if (!dir) return Promise.resolve(false);
    if (!this.manifestDirReady) {
      this.manifestDirReady = (async () => {
        if (!(await this.ensureDir())) return false;
        try {
          await fs.mkdir(dir, { recursive: true, mode: 0o700 });
          return true;
        } catch (error) {
          console.warn(
            `Dedup manifest cache: cannot use ${dir}: ${error instanceof Error ? error.message : String(error)}`
          );
          return false;
        }
      })();
    }
    return this.manifestDirReady;
  }

  /** A verified entry, or null (missing = miss; unreadable/corrupt = dropped + miss). */
  private async readManifestEntry(
    dir: string,
    fileName: string,
    relPath: string,
    manifestSize: number
  ): Promise<ManifestCacheEntry | null> {
    const fullPath = path.join(dir, fileName);
    let bytes: Buffer;
    try {
      bytes = await readFileBounded(
        fullPath,
        MAX_MANIFEST_CACHE_ENTRY_BYTES,
        `Cached chunk manifest ids ${fileName}`
      );
    } catch (error) {
      if (isMissing(error)) return null;
      await this.dropManifestEntry(fullPath);
      return null;
    }
    try {
      return decodeManifestCacheEntry(bytes, { relPath, manifestSize });
    } catch {
      await this.dropManifestEntry(fullPath);
      return null;
    }
  }

  private async dropManifestEntry(fullPath: string): Promise<void> {
    this.stats.manifestHealed += 1;
    await fs.unlink(fullPath).catch(() => {});
  }

  private async writeManifestEntry(
    dir: string,
    fileName: string,
    entry: ManifestCacheEntry
  ): Promise<void> {
    const tempPath = path.join(dir, `${TEMP_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`);
    try {
      await writeManifestCacheEntryFile(tempPath, entry);
      await fs.rename(tempPath, path.join(dir, fileName));
    } catch {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  /** Drop entries the complete manifest listing no longer matches, and old temps. */
  private async pruneManifests(listed: Map<string, StoreObjectInfo>): Promise<void> {
    const dir = this.manifestCacheDir();
    if (!dir) return;
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return;
    }
    const byStem = new Map<string, StoreObjectInfo>();
    for (const info of listed.values()) {
      if (isCacheableManifestInfo(info)) byStem.set(manifestCacheStem(info.name), info);
    }
    const now = Date.now();
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      if (entry.startsWith(TEMP_PREFIX)) {
        try {
          const stat = await fs.stat(fullPath);
          if (now - stat.mtimeMs >= TEMP_MAX_AGE_MS) await fs.unlink(fullPath);
        } catch {
          // Gone or unreadable: nothing to do.
        }
        continue;
      }
      const parsed = parseManifestCacheFileName(entry);
      const info = parsed ? byStem.get(parsed.stem) : undefined;
      if (parsed && info && parsed.size === info.size && parsed.token === cacheToken(info)) {
        continue;
      }
      try {
        await fs.rm(fullPath, { recursive: true, force: true });
        this.stats.manifestPruned += 1;
      } catch {
        // Concurrent prune / read: a later miss re-reads it.
      }
    }
  }

  sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number> {
    return this.inner.sweepTemp(olderThanMs, signal);
  }

  dispose(): Promise<void> {
    return this.inner.dispose();
  }
}

/** Wrap a remote (S3/SSH) chunk store with the index cache. */
export function createIndexCachedChunkStore(
  inner: ChunkStore,
  options: IndexCachedChunkStoreOptions
): IndexCachedChunkStore {
  return new IndexCachedChunkStore(inner, options);
}

/** The index-cache log line of a store, or null when it is not cached (local/peer). */
export function indexCacheLogLine(store: ChunkStore | null | undefined): string | null {
  return store instanceof IndexCachedChunkStore ? store.indexCacheLogLine() : null;
}

/**
 * Read `index/<name>` and decode it (decrypt + parse + checks). When the bytes
 * came from the local index cache and decoding fails, the cached entry is
 * dropped and the index is re-read from the store once before the error is
 * reported, so a corrupted cache can never break a backup, GC or restore.
 */
export async function readIndexDecoded<T>(
  store: ChunkStore,
  name: string,
  decode: (bytes: Uint8Array) => T | Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const bytes = await store.readIndex(name, signal);
  try {
    return await decode(bytes);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!store.evictCachedIndex || !(await store.evictCachedIndex(name))) throw error;
    const fresh = await store.readIndex(name, signal);
    return decode(fresh);
  }
}
