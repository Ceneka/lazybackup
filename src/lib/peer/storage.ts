import fs from 'fs/promises';
import { createReadStream, type Dirent } from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import { moveCappedTempToDest, writeCappedBodyToTempFile } from './capped-body';
import { withPeerLock } from './peer-lock';
import { assertDiskHasRoom, type StatfsFn } from './disk';
import { encodeStoreCursor, FOLDER_ID_RE, VERSION_ID_RE } from './store-policy';
import { PeerUploadLimitError } from './upload-limit';

export function getPeerStorageRoot(): string {
  const root = process.env.BACKUP_STORAGE_PATH || './backups';
  return path.resolve(root, 'peers');
}

export function assertSafePeerObjectKey(objectKey: string): string {
  const safe = objectKey.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!safe || safe.includes('..')) {
    throw new Error('Invalid object key');
  }
  return safe;
}

export function peerDataDir(peerId: string): string {
  return path.join(getPeerStorageRoot(), peerId);
}

export function peerObjectPath(peerId: string, objectKey: string): string {
  const safe = assertSafePeerObjectKey(objectKey);
  return path.join(peerDataDir(peerId), safe);
}

/** Upper bound on files/inodes a single peer may create in its namespace. */
export const MAX_PEER_OBJECTS = 20_000;

async function dirStats(dir: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0 };
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await dirStats(full);
      bytes += nested.bytes;
      files += nested.files;
    } else if (entry.isFile()) {
      const st = await fs.stat(full);
      bytes += st.size;
      files += 1;
    }
  }
  return { bytes, files };
}

async function dirSize(dir: string): Promise<number> {
  return (await dirStats(dir)).bytes;
}

/** Bytes this instance currently stores on behalf of a peer (read-only). */
export async function peerStorageBytes(peerId: string): Promise<number> {
  return dirSize(peerDataDir(peerId));
}

/** Per-peer generation: bumped on every write so cached summaries never outlive one. */
const storedByGeneration = new Map<string, number>();

function bumpStoredByGeneration(peerId: string): void {
  storedByGeneration.set(peerId, (storedByGeneration.get(peerId) ?? 0) + 1);
}

export async function recalculatePeerUsedBytes(peerId: string): Promise<number> {
  bumpStoredByGeneration(peerId);
  const used = await dirSize(peerDataDir(peerId));
  await db
    .update(peers)
    .set({ usedBytes: used, updatedAt: new Date(), lastActivityAt: new Date() })
    .where(eq(peers.id, peerId));
  return used;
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

export async function assertPeerQuota(
  peerId: string,
  quotaBytes: number,
  additionalBytes: number,
  replacingObjectKey?: string,
  statfn?: StatfsFn
): Promise<void> {
  const usage = await dirStats(peerDataDir(peerId));
  if (usage.files >= MAX_PEER_OBJECTS) {
    throw new Error(
      `Peer object limit reached (${MAX_PEER_OBJECTS} files); delete old objects first`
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
}

async function commitPeerObjectFile(
  peerId: string,
  objectKey: string,
  srcPath: string,
  size: number
): Promise<{ size: number; usedBytes: number }> {
  const dest = peerObjectPath(peerId, objectKey);
  await moveCappedTempToDest(srcPath, dest);
  const usedBytes = await recalculatePeerUsedBytes(peerId);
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
    const ingested = await writeCappedBodyToTempFile(body, declaredBytes);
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
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, data);
    const usedBytes = await recalculatePeerUsedBytes(peerId);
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
 * never reaching the peer root (or anything outside it).
 */
async function pruneEmptyParents(peerId: string, filePath: string): Promise<void> {
  const root = path.resolve(peerDataDir(peerId));
  let dir = path.dirname(path.resolve(filePath));
  while (dir.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(dir);
    } catch {
      return; // not empty (or already gone): stop here
    }
    dir = path.dirname(dir);
  }
}

export async function deletePeerObjectFile(
  peerId: string,
  objectKey: string
): Promise<{ usedBytes: number }> {
  return withPeerLock(peerId, async () => {
    const dest = peerObjectPath(peerId, objectKey);
    const removed = await fs.unlink(dest).then(
      () => true,
      () => false
    );
    if (removed) await pruneEmptyParents(peerId, dest);
    const usedBytes = await recalculatePeerUsedBytes(peerId);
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
    let deleted = 0;
    for (const dest of targets) {
      const removed = await fs.unlink(dest).then(
        () => true,
        () => false
      );
      if (!removed) continue;
      deleted += 1;
      await pruneEmptyParents(peerId, dest);
    }
    const usedBytes = await recalculatePeerUsedBytes(peerId);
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
  const prefix = options.prefix ? assertSafePeerObjectKey(options.prefix) : '';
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

const STORED_BY_TTL_MS = 15_000;
const storedByCache = new Map<
  string,
  { at: number; generation: number; value: PeerStoredBySummary }
>();

/**
 * What a LazyBro friend stores here, from one walk of `v1/` (cached briefly and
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
    const usedBytes = await recalculatePeerUsedBytes(peerId);
    return { usedBytes };
  });
}
