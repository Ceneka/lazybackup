/**
 * Sender-side catalog for deduplicated Bro Space destinations.
 *
 * Layout: `{BACKUP_STORAGE_PATH}/peers-dedup/<peerId>/<sha256(base)[0..16]>/{index,manifests}/`
 * It mirrors the indexes and manifests uploaded to that peer destination so the
 * sender can resolve chunks without listing the peer or recalling its data.
 * Pack data is never copied here. The destination has a single writer (this
 * instance), so the catalog is the authoritative local view of that store.
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { MAX_INDEX_BYTES, MAX_MANIFEST_BYTES, assertSafeIndexName, assertSafeManifestRelPath, isChunkManifestName, isSafeIndexName, isStoreTempFileName } from '@/lib/dedup';
import { readFileBounded } from '@/lib/dedup/store';

function storageRoot(): string {
  return path.resolve(process.env.BACKUP_STORAGE_PATH || './backups');
}

export function getPeerDedupRoot(): string {
  return path.join(storageRoot(), 'peers-dedup');
}

export function peerDedupDir(peerId: string): string {
  return path.join(getPeerDedupRoot(), peerId);
}

export function catalogBaseHash(base: string): string {
  return createHash('sha256').update(base, 'utf8').digest('hex').slice(0, 16);
}

export function peerDedupBaseDir(peerId: string, base: string): string {
  return path.join(peerDedupDir(peerId), catalogBaseHash(base));
}

export function peerDedupIndexDir(peerId: string, base: string): string {
  return path.join(peerDedupBaseDir(peerId, base), 'index');
}

export function peerDedupManifestsDir(peerId: string, base: string): string {
  return path.join(peerDedupBaseDir(peerId, base), 'manifests');
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function ensurePrivateDirs(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const root = getPeerDedupRoot();
  const resolved = path.resolve(dir);
  const resolvedRoot = path.resolve(root);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    // Defensive: never chmod outside the catalog tree.
    await fs.chmod(dir, 0o700).catch(() => {});
    return;
  }
  let current = resolved;
  for (;;) {
    await fs.chmod(current, 0o700).catch(() => {});
    if (current === resolvedRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function safeIndexPath(peerId: string, base: string, name: string): string {
  assertSafeIndexName(name);
  return path.join(peerDedupIndexDir(peerId, base), name);
}

function safeManifestPath(peerId: string, base: string, relPath: string): string {
  assertSafeManifestRelPath(relPath);
  const segments = relPath.split('/');
  return path.join(peerDedupManifestsDir(peerId, base), ...segments);
}

async function writeAtomicPrivate(
  dir: string,
  fileName: string,
  bytes: Uint8Array
): Promise<void> {
  await ensurePrivateDirs(dir);
  const finalPath = path.join(dir, fileName);
  const tempPath = path.join(
    dir,
    `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  );
  let created = false;
  try {
    const handle = await fs.open(tempPath, 'wx', 0o600);
    created = true;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.chmod(tempPath, 0o600).catch(() => {});
    await fs.rename(tempPath, finalPath);
    created = false;
  } catch (error) {
    if (created) await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function writeCatalogIndex(
  peerId: string,
  base: string,
  name: string,
  bytes: Uint8Array
): Promise<void> {
  assertSafeIndexName(name);
  await writeAtomicPrivate(peerDedupIndexDir(peerId, base), name, bytes);
}

export async function writeCatalogManifest(
  peerId: string,
  base: string,
  relPath: string,
  bytes: Uint8Array
): Promise<void> {
  const fullPath = safeManifestPath(peerId, base, relPath);
  await writeAtomicPrivate(path.dirname(fullPath), path.basename(fullPath), bytes);
}

export async function readCatalogIndex(
  peerId: string,
  base: string,
  name: string
): Promise<Uint8Array> {
  const fullPath = safeIndexPath(peerId, base, name);
  return readFileBounded(
    fullPath,
    MAX_INDEX_BYTES,
    `Chunk index ${name} in catalog for peer ${peerId}`
  );
}

export async function readCatalogManifest(
  peerId: string,
  base: string,
  relPath: string
): Promise<Uint8Array> {
  const fullPath = safeManifestPath(peerId, base, relPath);
  return readFileBounded(
    fullPath,
    MAX_MANIFEST_BYTES,
    `Chunk manifest ${relPath} in catalog for peer ${peerId}`
  );
}

export async function catalogIndexExists(
  peerId: string,
  base: string,
  name: string
): Promise<boolean> {
  try {
    await fs.access(safeIndexPath(peerId, base, name));
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export async function listCatalogIndexes(
  peerId: string,
  base: string
): Promise<Array<{ name: string; size: number; mtimeMs: number }>> {
  const dir = peerDedupIndexDir(peerId, base);
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const out: Array<{ name: string; size: number; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isSafeIndexName(entry.name)) continue;
    try {
      const st = await fs.stat(path.join(dir, entry.name));
      out.push({ name: entry.name, size: st.size, mtimeMs: st.mtimeMs });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

async function walkManifestFiles(
  root: string,
  prefix: string,
  depth: number,
  out: string[]
): Promise<void> {
  if (depth > 2) return;
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.') || entry.name === 'index') continue;
      if (depth < 1) {
        await walkManifestFiles(path.join(root, entry.name), rel, depth + 1, out);
      }
      continue;
    }
    if (entry.isFile() && isChunkManifestName(entry.name)) {
      out.push(rel);
    }
  }
}

export async function listCatalogManifests(
  peerId: string,
  base: string
): Promise<string[]> {
  const out: string[] = [];
  await walkManifestFiles(peerDedupManifestsDir(peerId, base), '', 0, out);
  out.sort();
  return out;
}

export async function deleteCatalogIndex(
  peerId: string,
  base: string,
  name: string
): Promise<void> {
  await fs.unlink(safeIndexPath(peerId, base, name)).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

export async function deleteCatalogManifest(
  peerId: string,
  base: string,
  relPath: string
): Promise<void> {
  await fs.unlink(safeManifestPath(peerId, base, relPath)).catch((error: unknown) => {
    if (!isMissing(error)) throw error;
  });
}

/** Remove every catalog file for a peer (called when a peer is removed/purged). */
export async function removePeerDedupCatalog(peerId: string): Promise<void> {
  await fs.rm(peerDedupDir(peerId), { recursive: true, force: true });
}

/** Remove empty directories left behind after deleting catalog copies. */
export async function pruneEmptyCatalogDirs(
  peerId: string,
  base: string
): Promise<void> {
  const pruneTree = async (dir: string): Promise<boolean> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return true;
      throw error;
    }
    let empty = true;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childEmpty = await pruneTree(path.join(dir, entry.name));
        if (!childEmpty) empty = false;
      } else {
        empty = false;
      }
    }
    if (empty) {
      await fs.rmdir(dir).catch(() => {});
    }
    return empty;
  };
  const baseDir = peerDedupBaseDir(peerId, base);
  await pruneTree(baseDir).catch(() => false);
  await fs.rmdir(peerDedupDir(peerId)).catch(() => {});
}

/** Sweep atomic-write temp files under one catalog base. Returns count removed. */
export async function sweepCatalogTemp(
  peerId: string,
  base: string,
  olderThanMs: number,
  signal?: AbortSignal
): Promise<number> {
  signal?.throwIfAborted();
  const now = Date.now();
  let removed = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 3) return;
    signal?.throwIfAborted();
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') && entry.name !== 'index' && entry.name !== 'manifests') {
          continue;
        }
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !isStoreTempFileName(entry.name)) continue;
      let st: import('fs').Stats;
      try {
        st = await fs.stat(full);
      } catch (error) {
        if (!isMissing(error)) throw error;
        continue;
      }
      if (now - st.mtimeMs < olderThanMs) continue;
      try {
        await fs.unlink(full);
        removed += 1;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  };
  await walk(peerDedupBaseDir(peerId, base), 0);
  return removed;
}

/**
 * Fallback lookup for a manifest catalog copy when the base is not known
 * (for example a tracking row whose history row is gone). The catalog base dir
 * name is the hash of `base`, so a candidate base can be verified exactly.
 */
export async function findCatalogManifestForObjectKey(
  peerId: string,
  objectKey: string
): Promise<{ base: string; baseDir: string; relPath: string } | null> {
  const root = peerDedupDir(peerId);
  let entries: import('fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const baseDir = path.join(root, entry.name);
    const manifestRoot = path.join(baseDir, 'manifests');
    const rels: string[] = [];
    await walkManifestFiles(manifestRoot, '', 0, rels);
    for (const relPath of rels) {
      let base = '';
      if (objectKey !== relPath) {
        if (!objectKey.endsWith(`/${relPath}`)) continue;
        base = objectKey.slice(0, -(relPath.length + 1));
      }
      if (catalogBaseHash(base) !== entry.name) continue;
      return { base, baseDir, relPath };
    }
  }
  return null;
}

export function joinPeerKey(...parts: string[]): string {
  return parts
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}
