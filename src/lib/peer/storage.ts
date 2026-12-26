import fs from 'fs/promises';
import { createReadStream, type Dirent } from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import {
  moveCappedTempToDest,
  sweepStaleUploadTemps,
  writeCappedBodyToTempFile,
} from './capped-body';
import { withPeerLock } from './peer-lock';
import { assertDiskHasRoom, assertInodesHaveRoom, type StatfsFn } from './disk';
import { encodeStoreCursor, FOLDER_ID_RE, VERSION_ID_RE } from './store-policy';
import { PeerUploadLimitError } from './upload-limit';
import {
  PEER_INCOMING_DIRNAME,
  dirStats,
  getPeerIncomingDir,
  getPeerStorageRoot,
  peerDataDir,
} from './namespace';
import {
  applyPeerUsageDelta,
  getPeerUsage,
  invalidatePeerUsage,
} from './usage-cache';

export {
  PEER_INCOMING_DIRNAME,
  getPeerIncomingDir,
  getPeerStorageRoot,
  peerDataDir,
};

/**
 * Object keys are free-form for direct/mailbox LazyBackup peers: the destination
 * prefix is user-chosen, so the limits sit well above any realistic path. The
 * real protection against inode exhaustion is counting directories toward
 * MAX_PEER_OBJECTS and the host inode floor, not the key shape.
 */
export const PEER_KEY_MAX_BYTES = 1024;
export const PEER_KEY_MAX_SEGMENTS = 32;

export function assertSafePeerObjectKey(objectKey: string): string {
  const safe = objectKey.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!safe || safe.includes('..')) {
    throw new Error('Invalid object key');
  }
  if (Buffer.byteLength(safe, 'utf8') > PEER_KEY_MAX_BYTES) {
    throw new Error(`Object key exceeds ${PEER_KEY_MAX_BYTES} bytes`);
  }
  const segments = safe.split('/');
  if (segments.length > PEER_KEY_MAX_SEGMENTS) {
    throw new Error(`Object key exceeds ${PEER_KEY_MAX_SEGMENTS} path segments`);
  }
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw new Error('Invalid object key');
  }
  return safe;
}

export function peerObjectPath(peerId: string, objectKey: string): string {
  const safe = assertSafePeerObjectKey(objectKey);
  return path.join(peerDataDir(peerId), safe);
}

/**
 * Upper bound on inodes a single peer may create in its namespace: files AND
 * directories. Counting only files let a peer create millions of empty
 * directories with 1-byte objects under a long key.
 */
export const MAX_PEER_OBJECTS = 20_000;

/** Files + directories currently in a peer's namespace (what MAX_PEER_OBJECTS limits). */
export async function peerObjectCount(peerId: string): Promise<number> {
  const stats = await dirStats(peerDataDir(peerId));
  return stats.files + stats.dirs;
}

/**
 * How many new directories writing `objectKey` would create, i.e. the leading
 * path segments that do not exist yet (the walk stops at the first missing one).
 */
async function missingDirsFor(peerId: string, objectKey: string): Promise<number> {
  const segments = assertSafePeerObjectKey(objectKey).split('/');
  const root = peerDataDir(peerId);
  for (let depth = 1; depth < segments.length; depth += 1) {
    const exists = await fs
      .stat(path.join(root, ...segments.slice(0, depth)))
      .then(() => true, () => false);
    if (!exists) return segments.length - depth;
  }
  return 0;
}

/** Bytes this instance currently stores on behalf of a peer (read-only). */
export async function peerStorageBytes(peerId: string): Promise<number> {
  return (await getPeerUsage(peerId)).bytes;
}

/**
 * Per-peer generation: bumped on every write so cached summaries never outlive
 * one. Shared through globalThis: the sync worker writes from another copy of
 * this module than the routes that read the summary.
 */
type GlobalWithStoredBy = typeof globalThis & {
  __lazybackupStoredByGeneration?: Map<string, number>;
};
const storedByGeneration = ((globalThis as GlobalWithStoredBy).__lazybackupStoredByGeneration ??=
  new Map<string, number>());

function bumpStoredByGeneration(peerId: string): void {
  storedByGeneration.set(peerId, (storedByGeneration.get(peerId) ?? 0) + 1);
}

/**
 * Persist a known usage total without walking the namespace. `activity: false`
 * (maintenance drift correction) leaves `lastActivityAt` alone so a daily
 * re-count never looks like friend activity in the UI.
 */
export async function persistPeerUsedBytes(
  peerId: string,
  usedBytes: number,
  options: { activity?: boolean } = {}
): Promise<number> {
  bumpStoredByGeneration(peerId);
  const now = new Date();
  await db
    .update(peers)
    .set(
      options.activity === false
        ? { usedBytes, updatedAt: now }
        : { usedBytes, updatedAt: now, lastActivityAt: now }
    )
    .where(eq(peers.id, peerId));
  return usedBytes;
}

async function persistCachedPeerUsedBytes(peerId: string): Promise<number> {
  const usage = await getPeerUsage(peerId);
  return persistPeerUsedBytes(peerId, usage.bytes);
}

export async function recalculatePeerUsedBytes(
  peerId: string,
  options: { activity?: boolean } = {}
): Promise<number> {
  invalidatePeerUsage(peerId);
  const usage = await getPeerUsage(peerId);
  return persistPeerUsedBytes(peerId, usage.bytes, options);
}

export async function existingObjectSize(
  peerId: string,
  objectKey: string
): Promise<number> {
  try {
    const existing = await fs.stat(peerObjectPath(peerId, objectKey));
    return existing.size;
  } catch {
    return 0;
  }
}

async function objectExists(peerId: string, objectKey: string): Promise<boolean> {
  try {
    return (await fs.stat(peerObjectPath(peerId, objectKey))).isFile();
  } catch {
    return false;
  }
}

type ExistingPeerFile = { exists: boolean; size: number };

async function statPeerFilePath(filePath: string): Promise<ExistingPeerFile> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return { exists: false, size: 0 };
    return { exists: true, size: st.size };
  } catch {
    return { exists: false, size: 0 };
  }
}

async function statPeerObjectFile(
  peerId: string,
  objectKey: string
): Promise<ExistingPeerFile> {
  return statPeerFilePath(peerObjectPath(peerId, objectKey));
}

/**
 * Snapshot the pre-write state (new vs overwrite, empty parents), perform the
 * write, then apply the matching usage delta to the cached totals.
 */
async function commitPeerObjectWrite(
  peerId: string,
  objectKey: string,
  newSize: number,
  write: () => Promise<void>
): Promise<number> {
  const before = await statPeerObjectFile(peerId, objectKey);
  const addedDirs = before.exists ? 0 : await missingDirsFor(peerId, objectKey);
  await write();
  if (before.exists) {
    applyPeerUsageDelta(peerId, { bytes: newSize - before.size });
  } else {
    applyPeerUsageDelta(peerId, {
      bytes: newSize,
      files: 1,
      dirs: addedDirs,
    });
  }
  return persistCachedPeerUsedBytes(peerId);
}

export async function assertPeerQuota(
  peerId: string,
  quotaBytes: number,
  additionalBytes: number,
  replacingObjectKey?: string,
  statfn?: StatfsFn,
  maxObjects: number = MAX_PEER_OBJECTS
): Promise<void> {
  const usage = await getPeerUsage(peerId);
  const replacingExisting =
    replacingObjectKey !== undefined && (await existingObjectSize(peerId, replacingObjectKey)) > 0;
  // Inodes the write adds: the object itself plus any directories it needs.
  // Overwriting an existing file adds none.
  const newInodes = replacingExisting
    ? 0
    : replacingObjectKey === undefined
      ? 1
      : 1 + (await missingDirsFor(peerId, replacingObjectKey));
  if (usage.files + usage.dirs + newInodes > maxObjects) {
    throw new Error(
      `Peer object limit reached (${maxObjects} files and folders); delete old objects first`
    );
  }
  let used = usage.bytes;
  if (replacingObjectKey) {
    used = Math.max(0, used - (await existingObjectSize(peerId, replacingObjectKey)));
  }
  if (used + additionalBytes > quotaBytes) {
    const remain = Math.max(0, quotaBytes - used);
    throw new Error(
      `Peer quota exceeded: need ${additionalBytes} bytes, only ${remain} bytes remaining of ${quotaBytes}`
    );
  }
  await assertDiskHasRoom({
    dir: getPeerStorageRoot(),
    neededBytes: additionalBytes,
    statfn,
  });
  // +1: the staged temp file itself holds an inode until it is renamed into place.
  await assertInodesHaveRoom({
    dir: getPeerStorageRoot(),
    neededInodes: newInodes + 1,
    statfn,
  });
}

async function commitPeerObjectFile(
  peerId: string,
  objectKey: string,
  srcPath: string,
  size: number
): Promise<{ size: number; usedBytes: number }> {
  const dest = peerObjectPath(peerId, objectKey);
  const usedBytes = await commitPeerObjectWrite(peerId, objectKey, size, () =>
    moveCappedTempToDest(srcPath, dest)
  );
  return { size, usedBytes };
}

/**
 * Stream a store PUT body under the per-peer lock: create-only check, quota
 * check, capped write, optional SHA-256 verification, then commit.
 */
export async function ingestPeerObjectUpload(options: {
  peerId: string;
  objectKey: string;
  quotaBytes: number;
  declaredBytes: number;
  body: ReadableStream<Uint8Array> | null;
  statfn?: StatfsFn;
  /** Refuse with 409 when the key already holds an object (checked under the lock). */
  createOnly?: boolean;
  /** Lowercase hex SHA-256 the body must have. A mismatch (422) stores nothing. */
  expectedSha256?: string;
}): Promise<{ size: number; usedBytes: number; sha256: string }> {
  const { peerId, objectKey, quotaBytes, declaredBytes, body, statfn } = options;
  return withPeerLock(peerId, async () => {
    if (options.createOnly && (await objectExists(peerId, objectKey))) {
      throw new PeerUploadLimitError('Object already exists', 409);
    }
    await assertPeerQuota(peerId, quotaBytes, declaredBytes, objectKey, statfn);
    const incoming = await ensurePeerIncomingDir();
    const ingested = await writeCappedBodyToTempFile(body, declaredBytes, incoming);
    try {
      if (ingested.size !== declaredBytes) {
        throw new Error(
          `Content-Length mismatch: declared ${declaredBytes} bytes, received ${ingested.size}`
        );
      }
      if (options.expectedSha256 !== undefined && ingested.sha256 !== options.expectedSha256) {
        throw new PeerUploadLimitError('Checksum mismatch', 422);
      }
      const written = await commitPeerObjectFile(
        peerId,
        objectKey,
        ingested.tempPath,
        ingested.size
      );
      return { ...written, sha256: ingested.sha256 };
    } finally {
      await ingested.cleanup();
    }
  });
}

/** Upload temps older than this (by newest mtime) are orphans from a crash. */
export const PEER_INCOMING_MAX_AGE_MS = 3600 * 1000;

/**
 * Create the staging dir (same filesystem as the peer namespaces) and drop
 * orphaned upload temps left by a crash. Active uploads keep writing, so their
 * mtime stays fresh and they are never swept.
 */
export async function ensurePeerIncomingDir(): Promise<string> {
  const dir = getPeerIncomingDir();
  await fs.mkdir(dir, { recursive: true });
  await sweepStaleUploadTemps(dir, PEER_INCOMING_MAX_AGE_MS).catch(() => 0);
  return dir;
}

export async function writePeerObject(
  peerId: string,
  objectKey: string,
  data: Buffer,
  quotaBytes: number,
  statfn?: StatfsFn
): Promise<{ size: number; usedBytes: number }> {
  return withPeerLock(peerId, async () => {
    await assertPeerQuota(peerId, quotaBytes, data.byteLength, objectKey, statfn);
    const dest = peerObjectPath(peerId, objectKey);
    const usedBytes = await commitPeerObjectWrite(
      peerId,
      objectKey,
      data.byteLength,
      async () => {
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, data);
      }
    );
    return { size: data.byteLength, usedBytes };
  });
}

export async function openPeerObjectStream(
  peerId: string,
  objectKey: string
): Promise<{ size: number; stream: ReturnType<typeof createReadStream> }> {
  const dest = peerObjectPath(peerId, objectKey);
  const stat = await fs.stat(dest);
  if (!stat.isFile()) throw new Error('Object is not a file');
  return { size: stat.size, stream: createReadStream(dest) };
}

/**
 * Remove directories left empty by a delete, walking up from the file but
 * never reaching the peer root (or anything outside it). Returns how many
 * directories were removed.
 */
async function pruneEmptyParents(peerId: string, filePath: string): Promise<number> {
  const root = path.resolve(peerDataDir(peerId));
  let dir = path.dirname(path.resolve(filePath));
  let removed = 0;
  while (dir.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(dir);
      removed += 1;
    } catch {
      return removed; // not empty (or already gone): stop here
    }
    dir = path.dirname(dir);
  }
  return removed;
}

function applyDeleteUsageDelta(
  peerId: string,
  before: ExistingPeerFile,
  dirsRemoved: number
): void {
  if (before.exists) {
    applyPeerUsageDelta(peerId, {
      bytes: -before.size,
      files: -1,
      dirs: -dirsRemoved,
    });
    return;
  }
  // The file appeared out of band between stat and unlink: drop the cache so
  // the next read re-walks instead of applying an unknown delta.
  invalidatePeerUsage(peerId);
}

export async function deletePeerObjectFile(
  peerId: string,
  objectKey: string
): Promise<{ usedBytes: number }> {
  return withPeerLock(peerId, async () => {
    const dest = peerObjectPath(peerId, objectKey);
    await getPeerUsage(peerId);
    const before = await statPeerFilePath(dest);
    const removed = await fs.unlink(dest).then(
      () => true,
      () => false
    );
    if (removed) {
      const dirsRemoved = await pruneEmptyParents(peerId, dest);
      applyDeleteUsageDelta(peerId, before, dirsRemoved);
    }
    const usedBytes = await persistCachedPeerUsedBytes(peerId);
    return { usedBytes };
  });
}

/**
 * Delete several objects under one lock. Every key is validated before anything
 * is removed, so a bad key in the batch leaves the namespace untouched. Missing
 * keys are ignored (idempotent); `deleted` counts the files actually removed.
 */
export async function deletePeerObjectFiles(
  peerId: string,
  objectKeys: string[]
): Promise<{ deleted: number; usedBytes: number }> {
  const targets = objectKeys.map((key) => peerObjectPath(peerId, key));
  return withPeerLock(peerId, async () => {
    await getPeerUsage(peerId);
    let deleted = 0;
    for (const dest of targets) {
      const before = await statPeerFilePath(dest);
      const removed = await fs.unlink(dest).then(
        () => true,
        () => false
      );
      if (!removed) continue;
      deleted += 1;
      const dirsRemoved = await pruneEmptyParents(peerId, dest);
      applyDeleteUsageDelta(peerId, before, dirsRemoved);
    }
    const usedBytes = await persistCachedPeerUsedBytes(peerId);
    return { deleted, usedBytes };
  });
}

/** Walk a directory tree and collect file keys (no stat calls). */
async function collectFileKeys(dir: string, keyPrefix: string, out: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const key = keyPrefix ? `${keyPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await collectFileKeys(full, key, out);
    } else if (entry.isFile()) {
      out.push(key);
    }
  }
}

export async function listPeerObjects(peerId: string): Promise<
  Array<{ key: string; size: number; mtime: string }>
> {
  const root = peerDataDir(peerId);
  const out: Array<{ key: string; size: number; mtime: string }> = [];

  async function walk(dir: string, prefix: string) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, key);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        out.push({ key, size: st.size, mtime: st.mtime.toISOString() });
      }
    }
  }

  await walk(root, '');
  return out;
}

export type PeerStoredObject = { key: string; size: number; mtime: string };

/**
 * One page of objects in key order. `prefix` and `after` (the decoded cursor)
 * are filters; only the page's objects are stat'ed. `nextCursor` is null on the
 * last page.
 */
export async function listPeerObjectsPage(
  peerId: string,
  options: { prefix?: string; after?: string; limit: number }
): Promise<{ objects: PeerStoredObject[]; nextCursor: string | null }> {
  const root = peerDataDir(peerId);
  // A trailing slash is a legitimate "folder" prefix; keep it for the filter but
  // validate the bare path.
  const rawPrefix = options.prefix ?? '';
  const bare = rawPrefix.replace(/\/+$/, '');
  const prefix = bare
    ? assertSafePeerObjectKey(bare) + (rawPrefix.endsWith('/') ? '/' : '')
    : '';
  // Only walk the directory that can contain the prefix.
  const slash = prefix.lastIndexOf('/');
  const walkRel = slash >= 0 ? prefix.slice(0, slash) : '';
  const keys: string[] = [];
  await collectFileKeys(walkRel ? path.join(root, walkRel) : root, walkRel, keys);
  keys.sort();

  const after = options.after;
  const matching = keys.filter(
    (key) => key.startsWith(prefix) && (after === undefined || key > after)
  );
  const page = matching.slice(0, options.limit);
  const objects: PeerStoredObject[] = [];
  for (const key of page) {
    const st = await fs.stat(path.join(root, key)).catch(() => null);
    if (!st || !st.isFile()) continue;
    objects.push({ key, size: st.size, mtime: st.mtime.toISOString() });
  }
  const nextCursor =
    matching.length > options.limit && page.length > 0
      ? encodeStoreCursor(page[page.length - 1])
      : null;
  return { objects, nextCursor };
}

export type PeerStoredBySummary = {
  /** Distinct folder ids with at least one version that has a manifest. */
  folders: number;
  /** Distinct (folder, version) pairs with a manifest. */
  versions: number;
  /** Every byte under `v1/` (parts, manifests and key escrow). */
  bytes: number;
  lastUploadAt: string | null;
};

/**
 * Long ceiling for the cached `storedBy` summary: every write to the peer
 * namespace bumps the generation below, so polling (15 s, 3 s during pairing)
 * must not re-walk `v1/` on its own. The TTL only bounds out-of-band changes.
 */
export const STORED_BY_TTL_MS = 6 * 60 * 60 * 1000;
const storedByCache = new Map<
  string,
  { at: number; generation: number; value: PeerStoredBySummary }
>();

/**
 * What a LazyBro friend stores here, from one walk of `v1/` (cached and
 * invalidated by every write to this peer's namespace).
 */
export async function peerStoredBySummary(
  peerId: string,
  now: number = Date.now()
): Promise<PeerStoredBySummary> {
  const cached = storedByCache.get(peerId);
  if (cached && now - cached.at < STORED_BY_TTL_MS && cached.generation === (storedByGeneration.get(peerId) ?? 0)) {
    return cached.value;
  }
  const generation = storedByGeneration.get(peerId) ?? 0;
  const value = await computeStoredBy(peerId);
  // Only cache when no write landed during the walk.
  if ((storedByGeneration.get(peerId) ?? 0) === generation) {
    storedByCache.set(peerId, { at: now, generation, value });
  }
  return value;
}

async function computeStoredBy(peerId: string): Promise<PeerStoredBySummary> {
  const folders = new Set<string>();
  const versions = new Set<string>();
  let bytes = 0;
  let newestMs = 0;

  async function walk(dir: string, rel: string[]): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, [...rel, entry.name]);
        continue;
      }
      if (!entry.isFile()) continue;
      const st = await fs.stat(full).catch(() => null);
      if (!st) continue;
      bytes += st.size;
      newestMs = Math.max(newestMs, st.mtimeMs);
      // rel = ['v1', 'f', folderId, versionId]; only manifests define a version.
      const [top, kind, folderId, versionId] = rel;
      if (
        rel.length === 4 &&
        top === 'v1' &&
        kind === 'f' &&
        entry.name === 'manifest.age' &&
        FOLDER_ID_RE.test(folderId) &&
        VERSION_ID_RE.test(versionId)
      ) {
        folders.add(folderId);
        versions.add(`${folderId}/${versionId}`);
      }
    }
  }

  await walk(path.join(peerDataDir(peerId), 'v1'), ['v1']);
  return {
    folders: folders.size,
    versions: versions.size,
    bytes,
    lastUploadAt: newestMs > 0 ? new Date(newestMs).toISOString() : null,
  };
}

/** Owner purge: delete everything this peer stored under `v1/` (lock-serialized). */
export async function purgePeerStoredBackups(peerId: string): Promise<{ usedBytes: number }> {
  return withPeerLock(peerId, async () => {
    await fs.rm(path.join(peerDataDir(peerId), 'v1'), { recursive: true, force: true });
    invalidatePeerUsage(peerId);
    const usedBytes = await recalculatePeerUsedBytes(peerId);
    return { usedBytes };
  });
}
