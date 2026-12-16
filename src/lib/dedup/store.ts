/**
 * Chunk store abstraction + local filesystem backend.
 *
 * A store is rooted at a destination base (`<base>`). Chunk objects live under
 * `<base>/.lazybackup-chunks/ab/<id>.gz[.age]`; manifests live at the base or in
 * version folders (`<base>/<version>/<archive>.chunks.json`). All relative
 * paths are POSIX.
 */
import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import { homedir } from 'os';
import path from 'path';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeChunkFileName,
  assertSafeManifestRelPath,
  isChunkManifestName,
  isSafeChunkFileName,
} from './manifest';

export type ChunkInfo = {
  size: number;
  mtimeMs: number;
};

export type ChunkStore = {
  /** Human label for logs, e.g. `local /backups/x` or `s3://bucket/prefix`. */
  readonly label: string;
  /** Keys are `ab/<id>.gz[.age]` relative chunk names. */
  listChunks(signal?: AbortSignal): Promise<Map<string, ChunkInfo>>;
  /** Must never leave a partially visible object under the final name. */
  putChunk(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Upload/commit any batched writes (SSH uploads its staging batch here). */
  flush(signal?: AbortSignal): Promise<void>;
  readChunk(name: string, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Optional batch reader (SSH uses one tar stream for several chunks).
   * Returns bytes keyed by chunk name; missing chunks throw ChunkMissingError.
   */
  readChunks?(
    names: readonly string[],
    signal?: AbortSignal
  ): Promise<Map<string, Uint8Array>>;
  deleteChunks(names: string[], signal?: AbortSignal): Promise<void>;
  /** Atomic write (temp + rename / single PutObject). */
  putManifest(relPath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Relative manifest paths at depth 1 and 2, excluding the chunk store dir. */
  listManifests(signal?: AbortSignal): Promise<string[]>;
  sweepIncoming?(olderThanMs: number, signal?: AbortSignal): Promise<void>;
  /** Release cached clients / local staging directories. Idempotent. */
  dispose?(): Promise<void>;
};

/** Missing chunk object; carries the relative chunk name for clear errors. */
export class ChunkMissingError extends Error {
  readonly code = 'ENOENT';
  readonly chunkName: string;

  constructor(chunkName: string, label?: string) {
    super(
      label
        ? `Chunk ${chunkName} is missing from ${label}`
        : `Chunk ${chunkName} is missing`
    );
    this.name = 'ChunkMissingError';
    this.chunkName = chunkName;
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

  constructor(options: LocalChunkStoreOptions) {
    this.baseDir = expandLocalBaseDir(options.baseDir);
    this.storeDir = path.join(this.baseDir, CHUNK_STORE_DIR);
    this.label = options.label ?? `local ${this.baseDir}`;
  }

  private chunkPath(name: string): string {
    assertSafeChunkFileName(name);
    return resolveLocalRelative(this.storeDir, name);
  }

  private manifestPath(relPath: string): string {
    assertSafeManifestRelPath(relPath);
    return resolveLocalRelative(this.baseDir, relPath);
  }

  async listChunks(signal?: AbortSignal): Promise<Map<string, ChunkInfo>> {
    signal?.throwIfAborted();
    const result = new Map<string, ChunkInfo>();
    let shardEntries: import('fs').Dirent[];
    try {
      shardEntries = await fs.readdir(this.storeDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return result;
      throw error;
    }
    for (const shard of shardEntries) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      signal?.throwIfAborted();
      const shardDir = path.join(this.storeDir, shard.name);
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(shardDir, { withFileTypes: true });
      } catch (error) {
        if (isNodeMissingError(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const name = `${shard.name}/${entry.name}`;
        if (!isSafeChunkFileName(name)) continue;
        try {
          const stat = await fs.stat(path.join(shardDir, entry.name));
          result.set(name, { size: stat.size, mtimeMs: stat.mtimeMs });
        } catch (error) {
          if (!isNodeMissingError(error)) throw error;
        }
      }
    }
    return result;
  }

  async putChunk(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const finalPath = this.chunkPath(name);
    const dir = path.dirname(finalPath);
    await fs.mkdir(dir, { recursive: true });
    const tempPath = path.join(
      dir,
      `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
    );
    try {
      signal?.throwIfAborted();
      await fs.writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 });
      signal?.throwIfAborted();
      await fs.rename(tempPath, finalPath);
    } catch (error) {
      await fs.unlink(tempPath).catch(() => {});
      throw error;
    }
  }

  async flush(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
  }

  async readChunk(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const fullPath = this.chunkPath(name);
    try {
      return await readFileBounded(
        fullPath,
        MAX_STORED_CHUNK_BYTES,
        `Stored chunk ${name} in ${this.label}`
      );
    } catch (error) {
      if (isNodeMissingError(error)) throw new ChunkMissingError(name, this.label);
      throw error;
    }
  }

  async deleteChunks(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) {
      this.chunkPath(name);
    }
    for (const name of names) {
      signal?.throwIfAborted();
      await fs.unlink(this.chunkPath(name)).catch((error) => {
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
    try {
      signal?.throwIfAborted();
      await fs.writeFile(tempPath, bytes, { flag: 'wx', mode: 0o600 });
      signal?.throwIfAborted();
      await fs.rename(tempPath, finalPath);
    } catch (error) {
      await fs.unlink(tempPath).catch(() => {});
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
      if (!entry.isDirectory() || entry.name === CHUNK_STORE_DIR || entry.name.startsWith('.')) {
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

  /** Delete leftover temp files this store creates (older than `olderThanMs`). */
  async sweepIncoming(olderThanMs: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = Date.now();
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
      await fs.unlink(fullPath).catch((error) => {
        if (!isNodeMissingError(error)) throw error;
      });
    };

    // Chunk write temps: <storeDir>/<2hex>/.tmp-*
    let shardEntries: import('fs').Dirent[];
    try {
      shardEntries = await fs.readdir(this.storeDir, { withFileTypes: true });
    } catch (error) {
      if (!isNodeMissingError(error)) throw error;
      shardEntries = [];
    }
    for (const shard of shardEntries) {
      if (!shard.isDirectory() || !/^[0-9a-f]{2}$/.test(shard.name)) continue;
      const shardDir = path.join(this.storeDir, shard.name);
      let entries: import('fs').Dirent[];
      try {
        entries = await fs.readdir(shardDir, { withFileTypes: true });
      } catch (error) {
        if (isNodeMissingError(error)) continue;
        throw error;
      }
      for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith('.tmp-')) {
          await removeIfOld(path.join(shardDir, entry.name));
        }
      }
    }

    // Manifest write temps: .<manifest>.chunks.json.<hex>.tmp at base or a
    // version folder.
    const manifestTempRe = /^\..+\.chunks\.json\.[0-9a-f]+\.tmp$/;
    let rootEntries: import('fs').Dirent[];
    try {
      rootEntries = await fs.readdir(this.baseDir, { withFileTypes: true });
    } catch (error) {
      if (isNodeMissingError(error)) return;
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
  }

  async dispose(): Promise<void> {
    // Local filesystem store has no cached handle/temp dir to release.
  }
}

export function createLocalChunkStore(options: LocalChunkStoreOptions): LocalChunkStore {
  return new LocalChunkStore(options);
}
