/**
 * Chunk store abstraction + local filesystem backend.
 *
 * A store is rooted at a destination base (`<base>`). Chunk blobs are grouped
 * into pack files under `<base>/.lazybackup-chunks/packs/<packId>.pack` with
 * one index per pack under `<base>/.lazybackup-chunks/index/<packId>.idx[.age]`;
 * manifests live at the base or in version folders
 * (`<base>/<version>/<archive>.chunks.json`). All relative paths are POSIX.
 */
import { constants as fsConstants } from 'fs';
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import { homedir } from 'os';
import path from 'path';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  assertSafeManifestRelPath,
  isChunkManifestName,
} from './manifest';
import {
  INDEX_DIR,
  MAX_INDEX_BYTES,
  PACKS_DIR,
  assertPackId,
  assertPackRanges,
  assertSafeIndexName,
  isSafeIndexName,
  isStoreTempFileName,
  packFileName,
  packIdFromPackFileName,
  type PackRange,
} from './pack-index';

export type StoreObjectInfo = {
  name: string;
  size: number;
  mtimeMs: number;
  /** S3 ETag as listed (quotes kept); absent for local/SSH/peer listings. */
  etag?: string;
  /** Inode number (SSH manifest listings); a rename onto the name changes it. */
  inode?: number;
};

/** What chunk GC needs from one manifest (see `readManifestLiveChunkIds`). */
export type ManifestLiveChunkIds = {
  /** Byte size of the manifest. */
  manifestSize: number;
  /** Concatenated 32-byte chunk ids to keep alive (empty when the manifest's `store` is elsewhere). */
  ids: Uint8Array;
  /** Manifest JSON bytes parsed by this call (0 when served from a local cache). */
  parsedBytes: number;
};

/**
 * Created by the filesystem at the root of a disk, root-only and never ours.
 * Listings skip exactly this name at the destination root; any other folder
 * that cannot be read could hold a manifest and must fail the listing.
 */
export const FSCK_DIR = 'lost+found';

export type ChunkStore = {
  /** Human label for logs, e.g. `local /backups/x` or `s3://bucket/prefix`. */
  readonly label: string;
  /** Packs in the store; `name` is the pack id. Temp files are never listed. */
  listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]>;
  /** Indexes in the store; `name` is `<packId>.idx` or `<packId>.idx.age`. */
  listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]>;
  /** Atomically place an existing local file at `packs/<packId>.pack`. */
  putPack(packId: string, localFilePath: string, signal?: AbortSignal): Promise<void>;
  /** Atomically write `index/<name>`. */
  putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Read `index/<name>`, capped at MAX_INDEX_BYTES. */
  readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Read exact byte ranges from `packs/<packId>.pack`. */
  readPackRanges(
    packId: string,
    ranges: readonly PackRange[],
    signal?: AbortSignal
  ): Promise<Uint8Array[]>;
  deletePacks(packIds: string[], signal?: AbortSignal): Promise<void>;
  deleteIndexes(names: string[], signal?: AbortSignal): Promise<void>;
  /**
   * Optional (index cache): drop the locally cached copy of `name` when the
   * last read was served from it. True means "re-read it from the store".
   */
  evictCachedIndex?(name: string): Promise<boolean>;
  /** Optional pre-filter: drop packs that must not be deleted right now (e.g. open recall). */
  filterDeletablePackIds?(
    packIds: string[],
    signal?: AbortSignal
  ): Promise<string[]>;
  /** Optional pre-filter: drop indexes that must not be deleted right now. */
  filterDeletableIndexNames?(
    names: string[],
    signal?: AbortSignal
  ): Promise<string[]>;
  /** Atomic write (temp + rename / single PutObject). */
  putManifest(relPath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Relative manifest paths at depth 1 and 2, excluding the chunk store dir. */
  listManifests(signal?: AbortSignal): Promise<string[]>;
  /**
   * Optional: the same manifests as `listManifests` with size/mtime (and ETag
   * on S3, inode on SSH), `name` being the rel path. Size 0 means unknown.
   */
  listManifestInfos?(signal?: AbortSignal): Promise<StoreObjectInfo[]>;
  /**
   * Optional (manifest cache): the chunk ids one manifest keeps alive, read
   * and validated exactly like `parseChunkManifest` + `manifestStoreResolvesToStore`
   * would, possibly from a local cache entry instead of the store.
   */
  readManifestLiveChunkIds?(
    relPath: string,
    signal?: AbortSignal
  ): Promise<ManifestLiveChunkIds>;
  /** Remove stale temp objects. Returns the number removed. */
  sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number>;
  /** Release cached clients / resources. Idempotent. */
  dispose(): Promise<void>;
};

/** Missing pack/index; carries the object name for clear errors. */
export class ChunkMissingError extends Error {
  readonly code = 'ENOENT';
  readonly chunkName: string;
  readonly kind: 'pack' | 'index' | 'chunk';

  constructor(
    objectName: string,
    label?: string,
    kind: 'pack' | 'index' | 'chunk' = 'pack'
  ) {
    const noun = kind === 'index' ? 'Index' : kind === 'chunk' ? 'Chunk' : 'Pack';
    super(
      label
        ? `${noun} ${objectName} is missing from ${label}`
        : `${noun} ${objectName} is missing`
    );
    this.name = 'ChunkMissingError';
    this.chunkName = objectName;
    this.kind = kind;
  }
}

export function isChunkMissingError(error: unknown): boolean {
  if (error instanceof ChunkMissingError) return true;
  if (!error || typeof error !== 'object') return false;
  const value = error as {
    code?: unknown;
    name?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const code = value.code ?? value.Code ?? value.name;
  if (code === 'ENOENT' || code === 'NoSuchKey' || code === 'NotFound') return true;
  return value.$metadata?.httpStatusCode === 404;
}

export function expandLocalBaseDir(baseDir: string): string {
  if (!baseDir || /[\0\r\n]/.test(baseDir)) {
    throw new Error(`Invalid local base directory: ${JSON.stringify(baseDir)}`);
  }
  const expanded = baseDir.startsWith('~')
    ? baseDir.replace(/^~(?=\/|$)/, process.env.HOME || homedir())
    : baseDir;
  return path.resolve(expanded);
}

/** Resolve a validated POSIX relative path under a local root (no traversal). */
export function resolveLocalRelative(rootDir: string, relPath: string): string {
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new Error(`Unsafe relative path: ${JSON.stringify(relPath)}`);
    }
  }
  return path.join(rootDir, ...segments);
}

function isNodeMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}


/** Best-effort fsync of a directory after a rename (durability across power loss). */
async function syncDirectory(dirPath: string): Promise<void> {
  try {
    const handle = await fs.open(dirPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code !== 'EINVAL' &&
      code !== 'ENOTSUP' &&
      code !== 'EISDIR' &&
      code !== 'EPERM' &&
      code !== 'EACCES' &&
      code !== 'EROFS'
    ) {
      throw error;
    }
  }
}

function randomTempName(): string {
  return `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
}

/**
 * Read a local file with a hard byte cap (stat check + bounded read loop) so a
 * compromised destination cannot make restore buffer an unbounded file.
 */
export async function readFileBounded(
  fullPath: string,
  maxBytes: number,
  description: string
): Promise<Buffer> {
  const handle = await fs.open(fullPath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size > maxBytes) {
      throw new Error(
        `${description} exceeds maximum size of ${maxBytes} bytes (${stat.size} bytes)`
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const room = maxBytes - total;
      const toRead = Math.min(64 * 1024, room + 1);
      const buffer = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buffer, 0, toRead, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `${description} exceeds maximum size of ${maxBytes} bytes`
        );
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close().catch(() => {});
  }
}

export type LocalChunkStoreOptions = {
  /** Destination base directory (where manifests live). `~/…` is expanded. */
  baseDir: string;
  /** Override the log label (default `local <resolved base>`). */
  label?: string;
};

export class LocalChunkStore implements ChunkStore {
  readonly label: string;
  readonly baseDir: string;
  readonly storeDir: string;
  readonly packsDir: string;
  readonly indexDir: string;

  constructor(options: LocalChunkStoreOptions) {
    this.baseDir = expandLocalBaseDir(options.baseDir);
    this.storeDir = path.join(this.baseDir, CHUNK_STORE_DIR);
    this.packsDir = path.join(this.storeDir, PACKS_DIR);
    this.indexDir = path.join(this.storeDir, INDEX_DIR);
    this.label = options.label ?? `local ${this.baseDir}`;
  }

  private packPath(packId: string): string {
    assertPackId(packId);
    return resolveLocalRelative(this.packsDir, packFileName(packId));
  }

  private indexPath(name: string): string {
    assertSafeIndexName(name);
    return resolveLocalRelative(this.indexDir, name);
  }

  private manifestPath(relPath: string): string {
    assertSafeManifestRelPath(relPath);
    return resolveLocalRelative(this.baseDir, relPath);
  }

  async listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const result: StoreObjectInfo[] = [];
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(this.packsDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return result;
      throw error;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isFile()) continue;
      const packId = packIdFromPackFileName(entry.name);
      if (!packId) continue;
      try {
        const stat = await fs.stat(path.join(this.packsDir, entry.name));
        result.push({ name: packId, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (error) {
        if (!isNodeMissingError(error)) throw error;
      }
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const result: StoreObjectInfo[] = [];
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(this.indexDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return result;
      throw error;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isFile() || !isSafeIndexName(entry.name)) continue;
      try {
        const stat = await fs.stat(path.join(this.indexDir, entry.name));
        result.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch (error) {
        if (!isNodeMissingError(error)) throw error;
      }
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  async putPack(packId: string, localFilePath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const finalPath = this.packPath(packId);
    const sourceStat = await fs.stat(localFilePath);
    if (!sourceStat.isFile()) {
      throw new Error(`Pack source ${localFilePath} is not a regular file`);
    }
    await fs.mkdir(this.packsDir, { recursive: true });
    const tempPath = path.join(this.packsDir, randomTempName());
    let tempCreated = false;
    try {
      signal?.throwIfAborted();
      try {
        await fs.rename(localFilePath, tempPath);
        tempCreated = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        await fs.copyFile(localFilePath, tempPath, fsConstants.COPYFILE_EXCL);
        tempCreated = true;
        await fs.unlink(localFilePath).catch(() => {});
      }
      signal?.throwIfAborted();
      // Sync before rename so a crash cannot expose a truncated final pack.
      const handle = await fs.open(tempPath, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.chmod(tempPath, 0o600).catch(() => {});
      signal?.throwIfAborted();
      await fs.rename(tempPath, finalPath);
      tempCreated = false;
      await syncDirectory(this.packsDir);
    } catch (error) {
      if (tempCreated) await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  async putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const finalPath = this.indexPath(name);
    await fs.mkdir(this.indexDir, { recursive: true });
    const tempPath = path.join(this.indexDir, randomTempName());
    let tempCreated = false;
    try {
      signal?.throwIfAborted();
      const handle = await fs.open(tempPath, 'wx', 0o600);
      tempCreated = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      await fs.rename(tempPath, finalPath);
      tempCreated = false;
      await syncDirectory(this.indexDir);
    } catch (error) {
      if (tempCreated) await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const fullPath = this.indexPath(name);
    try {
      return await readFileBounded(
        fullPath,
        MAX_INDEX_BYTES,
        `Chunk index ${name} in ${this.label}`
      );
    } catch (error) {
      if (isNodeMissingError(error)) throw new ChunkMissingError(name, this.label, 'index');
      throw error;
    }
  }

  async readPackRanges(
    packId: string,
    ranges: readonly PackRange[],
    signal?: AbortSignal
  ): Promise<Uint8Array[]> {
    signal?.throwIfAborted();
    assertPackId(packId);
    assertPackRanges(ranges);
    const packFile = packFileName(packId);
    const fullPath = this.packPath(packId);
    if (ranges.length === 0) return [];
    let handle: import('fs/promises').FileHandle;
    try {
      handle = await fs.open(fullPath, 'r');
    } catch (error) {
      if (isNodeMissingError(error)) throw new ChunkMissingError(packFile, this.label, 'pack');
      throw error;
    }
    try {
      const results: Uint8Array[] = [];
      for (const range of ranges) {
        signal?.throwIfAborted();
        const buffer = Buffer.allocUnsafe(range.length);
        let filled = 0;
        while (filled < range.length) {
          const { bytesRead } = await handle.read(
            buffer,
            filled,
            range.length - filled,
            range.offset + filled
          );
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        if (filled !== range.length) {
          throw new Error(
            `Pack ${packFile} range ${range.offset}+${range.length} in ${this.label} integrity check failed: expected exactly ${range.length} bytes, got ${filled}`
          );
        }
        results.push(buffer);
      }
      return results;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async deletePacks(packIds: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const packId of packIds) assertPackId(packId);
    for (const packId of packIds) {
      signal?.throwIfAborted();
      await fs.unlink(this.packPath(packId)).catch((error) => {
        if (!isNodeMissingError(error)) throw error;
      });
    }
  }

  async deleteIndexes(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) assertSafeIndexName(name);
    for (const name of names) {
      signal?.throwIfAborted();
      await fs.unlink(this.indexPath(name)).catch((error) => {
        if (!isNodeMissingError(error)) throw error;
      });
    }
  }

  async putManifest(relPath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const finalPath = this.manifestPath(relPath);
    const dir = path.dirname(finalPath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = path.join(
      dir,
      `.${path.basename(finalPath)}.${randomBytes(6).toString('hex')}.tmp`
    );
    let tempCreated = false;
    try {
      signal?.throwIfAborted();
      const handle = await fs.open(tempPath, 'wx', 0o600);
      tempCreated = true;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      await fs.rename(tempPath, finalPath);
      tempCreated = false;
      await syncDirectory(dir);
    } catch (error) {
      if (tempCreated) await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const fullPath = this.manifestPath(relPath);
    try {
      return await readFileBounded(
        fullPath,
        MAX_MANIFEST_BYTES,
        `Chunk manifest ${relPath} in ${this.label}`
      );
    } catch (error) {
      if (isNodeMissingError(error)) {
        const missing = new Error(
          `Chunk manifest ${relPath} not found in ${this.label}`
        ) as NodeJS.ErrnoException;
        missing.code = 'ENOENT';
        throw missing;
      }
      throw error;
    }
  }

  async listManifests(signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    let rootEntries: import('fs').Dirent[];
    try {
      rootEntries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return [];
      throw error;
    }
    const manifests: string[] = [];
    for (const entry of rootEntries) {
      signal?.throwIfAborted();
      if (entry.isFile()) {
        if (isChunkManifestName(entry.name)) manifests.push(entry.name);
        continue;
      }
      if (
        !entry.isDirectory() ||
        entry.name === CHUNK_STORE_DIR ||
        entry.name === FSCK_DIR ||
        entry.name.startsWith('.')
      ) {
        continue;
      }
      const childDir = path.join(this.baseDir, entry.name);
      let children: import('fs').Dirent[];
      try {
        children = await fs.readdir(childDir, { withFileTypes: true });
      } catch (error) {
        if (isNodeMissingError(error)) continue;
        throw error;
      }
      for (const child of children) {
        if (child.isFile() && isChunkManifestName(child.name)) {
          manifests.push(`${entry.name}/${child.name}`);
        }
      }
    }
    manifests.sort();
    return manifests;
  }

  /** Remove stale store temp files and manifest write temps. Returns count. */
  async sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const now = Date.now();
    let removed = 0;
    const isOld = async (fullPath: string): Promise<boolean> => {
      try {
        const stat = await fs.stat(fullPath);
        return now - stat.mtimeMs >= olderThanMs;
      } catch (error) {
        if (isNodeMissingError(error)) return false;
        throw error;
      }
    };
    const removeIfOld = async (fullPath: string): Promise<void> => {
      signal?.throwIfAborted();
      if (!(await isOld(fullPath))) return;
      try {
        await fs.unlink(fullPath);
        removed += 1;
      } catch (error) {
        if (!isNodeMissingError(error)) throw error;
      }
    };

    // Pack/index write temps: packs/.tmp-* and index/.tmp-*.
    for (const dir of [this.packsDir, this.indexDir]) {
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isNodeMissingError(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !isStoreTempFileName(entry.name)) continue;
        await removeIfOld(path.join(dir, entry.name));
      }
    }

    // Manifest write temps: .<manifest>.chunks.json.<hex>.tmp at base or a
    // version folder.
    const manifestTempRe = /^\..+\.chunks\.json\.[0-9a-f]+\.tmp$/;
    let rootEntries: import('fs').Dirent[];
    try {
      rootEntries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return removed;
      throw error;
    }
    for (const entry of rootEntries) {
      if (entry.isFile() && manifestTempRe.test(entry.name)) {
        await removeIfOld(path.join(this.baseDir, entry.name));
        continue;
      }
      if (
        !entry.isDirectory() ||
        entry.name === CHUNK_STORE_DIR ||
        entry.name === FSCK_DIR ||
        entry.name.startsWith('.')
      ) {
        continue;
      }
      const childDir = path.join(this.baseDir, entry.name);
      let children: import('fs').Dirent[];
      try {
        children = await fs.readdir(childDir, { withFileTypes: true });
      } catch (error) {
        if (isNodeMissingError(error)) continue;
        throw error;
      }
      for (const child of children) {
        if (child.isFile() && manifestTempRe.test(child.name)) {
          await removeIfOld(path.join(childDir, child.name));
        }
      }
    }
    return removed;
  }

  async dispose(): Promise<void> {
    // Local filesystem store has no cached handle/temp dir to release.
  }
}

export function createLocalChunkStore(options: LocalChunkStoreOptions): LocalChunkStore {
  return new LocalChunkStore(options);
}
