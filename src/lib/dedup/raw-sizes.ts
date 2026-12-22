/**
 * Local, disposable cache of per-chunk plaintext sizes for deduplicated
 * manifests.
 *
 * The frozen manifest v2 and pack-index v1 formats store chunk ids and stored
 * blob ranges, not each chunk's uncompressed size. The size is known exactly
 * when a run lands (the chunker saw the bytes before gzip/age), so landing
 * stores it best-effort here keyed by the manifest's sha256:
 *
 *   `<instanceDataDir>/cache/archive-index/raws/<manifestSha256>.bin`
 *
 *   "LBRAWSZ1" | u32 LE count | count × u32 LE rawSize | sha256(payload)
 *
 * The cache never lives at the destination and is never required: a missing,
 * corrupt or stale entry makes callers fall back to a sequential read (which
 * can rebuild it). Reading/writing is atomic (temp + fsync + rename, 0600).
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { instanceDataDir } from '@/lib/backup/local-paths';
import { MAX_MANIFEST_CHUNKS } from './manifest';

export const RAW_SIZES_MAGIC = Buffer.from('LBRAWSZ1', 'ascii');
export const RAW_SIZES_SUFFIX = '.bin';
const HEADER_BYTES = RAW_SIZES_MAGIC.length + 4;
const CHECKSUM_BYTES = 32;
const MAX_RAW_CHUNK_BYTES = 512 * 1024;

export type RawSizesCacheOptions = {
  /** Override the archive-index cache root (`null` disables the cache). Tests use this. */
  root?: string | null;
};

const HEX64_RE = /^[0-9a-f]{64}$/;

/** `<instanceDataDir>/cache/archive-index`, or null when there is no file DB/data dir. */
export function archiveIndexCacheRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  void env;
  const dataDir = instanceDataDir();
  return dataDir ? path.join(dataDir, 'cache', 'archive-index') : null;
}

export function resolveArchiveIndexCacheRoot(options: RawSizesCacheOptions = {}): string | null {
  if (options.root !== undefined) return options.root === null ? null : options.root;
  return archiveIndexCacheRootFromEnv();
}

export function resolveRawSizesDir(options: RawSizesCacheOptions = {}): string | null {
  const root = resolveArchiveIndexCacheRoot(options);
  return root ? path.join(root, 'raws') : null;
}

export function resolveRawSizesPath(
  manifestSha256: string,
  options: RawSizesCacheOptions = {}
): string | null {
  if (!HEX64_RE.test(manifestSha256)) {
    throw new Error(`Invalid manifest sha256 for raw-size cache: ${JSON.stringify(manifestSha256)}`);
  }
  const dir = resolveRawSizesDir(options);
  return dir ? path.join(dir, `${manifestSha256}${RAW_SIZES_SUFFIX}`) : null;
}

export type RawSizesSource =
  | Uint32Array
  | readonly number[]
  | { length: number; get(index: number): number };

function rawSizeAt(source: RawSizesSource, index: number): number {
  return Array.isArray(source) || source instanceof Uint32Array
    ? (source as readonly number[])[index]!
    : (source as { get(index: number): number }).get(index);
}

export function encodeRawSizes(rawSizes: RawSizesSource): Buffer {
  const count = rawSizes.length;
  if (!Number.isInteger(count) || count < 1 || count > MAX_MANIFEST_CHUNKS) {
    throw new Error(`Invalid raw-size cache chunk count: ${count}`);
  }
  const payload = Buffer.allocUnsafe(HEADER_BYTES + count * 4);
  RAW_SIZES_MAGIC.copy(payload, 0);
  payload.writeUInt32LE(count, RAW_SIZES_MAGIC.length);
  let offset = HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    const size = rawSizeAt(rawSizes, i);
    if (!Number.isInteger(size) || size < 1 || size > MAX_RAW_CHUNK_BYTES) {
      throw new Error(`Invalid raw chunk size at index ${i}: ${String(size)}`);
    }
    payload.writeUInt32LE(size, offset);
    offset += 4;
  }
  const checksum = createHash('sha256').update(payload).digest();
  return Buffer.concat([payload, checksum]);
}

export function decodeRawSizes(bytes: Uint8Array): Uint32Array {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.byteLength < HEADER_BYTES + CHECKSUM_BYTES) {
    throw new Error('Raw-size cache is truncated');
  }
  if (!buf.subarray(0, RAW_SIZES_MAGIC.length).equals(RAW_SIZES_MAGIC)) {
    throw new Error('Raw-size cache has an invalid header');
  }
  const count = buf.readUInt32LE(RAW_SIZES_MAGIC.length);
  if (count < 1 || count > MAX_MANIFEST_CHUNKS) {
    throw new Error(`Raw-size cache has an invalid chunk count: ${count}`);
  }
  const expectedBytes = HEADER_BYTES + count * 4 + CHECKSUM_BYTES;
  if (buf.byteLength !== expectedBytes) {
    throw new Error(
      `Raw-size cache size ${buf.byteLength} does not match ${expectedBytes} bytes for ${count} chunks`
    );
  }
  const payload = buf.subarray(0, buf.byteLength - CHECKSUM_BYTES);
  const actual = createHash('sha256').update(payload).digest();
  const stored = buf.subarray(buf.byteLength - CHECKSUM_BYTES);
  if (!actual.equals(stored)) {
    throw new Error('Raw-size cache checksum mismatch');
  }
  const sizes = new Uint32Array(count);
  let offset = HEADER_BYTES;
  for (let i = 0; i < count; i += 1) {
    const size = buf.readUInt32LE(offset);
    if (size < 1 || size > MAX_RAW_CHUNK_BYTES) {
      throw new Error(`Raw-size cache has an invalid chunk size at index ${i}: ${size}`);
    }
    sizes[i] = size;
    offset += 4;
  }
  return sizes;
}

/** Atomically write the raw sizes for a manifest. Returns false when disabled. */
export async function writeRawSizesCache(
  manifestSha256: string,
  rawSizes: RawSizesSource,
  options: RawSizesCacheOptions = {}
): Promise<boolean> {
  const finalPath = resolveRawSizesPath(manifestSha256, options);
  if (!finalPath) return false;
  const bytes = encodeRawSizes(rawSizes);
  const dir = path.dirname(finalPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(finalPath)}.${randomBytes(6).toString('hex')}.tmp`
  );
  const handle = await fs.open(tempPath, 'wx', 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
      offset += bytesWritten;
    }
    await handle.sync().catch(() => {});
    await handle.close();
    await fs.chmod(tempPath, 0o600).catch(() => {});
    await fs.rename(tempPath, finalPath);
    return true;
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Best-effort write for landing: a cache failure must never affect a backup. */
export async function storeRawSizesCacheBestEffort(
  manifestSha256: string,
  rawSizes: RawSizesSource,
  options: RawSizesCacheOptions = {}
): Promise<void> {
  try {
    await writeRawSizesCache(manifestSha256, rawSizes, options);
  } catch (error) {
    console.warn(
      `Could not cache chunk raw sizes for manifest ${manifestSha256}:`,
      error instanceof Error ? error.message : error
    );
  }
}

/** Read and validate cached raw sizes; null when missing or corrupt (corrupt removed). */
export async function readRawSizesCache(
  manifestSha256: string,
  options: RawSizesCacheOptions = {}
): Promise<Uint32Array | null> {
  let finalPath: string | null;
  try {
    finalPath = resolveRawSizesPath(manifestSha256, options);
  } catch {
    return null;
  }
  if (!finalPath) return null;
  let bytes: Buffer;
  try {
    const st = await fs.stat(finalPath);
    if (!st.isFile()) return null;
    // Hard cap: 4M chunks × 4 bytes + header/checksum.
    if (st.size > HEADER_BYTES + MAX_MANIFEST_CHUNKS * 4 + CHECKSUM_BYTES) {
      await fs.unlink(finalPath).catch(() => {});
      return null;
    }
    bytes = await fs.readFile(finalPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null;
  }
  try {
    return decodeRawSizes(bytes);
  } catch {
    await fs.unlink(finalPath).catch(() => {});
    return null;
  }
}

/** Remove cached raw sizes for a manifest (artifact/history cleanup). */
export async function removeRawSizesCache(
  manifestSha256: string,
  options: RawSizesCacheOptions = {}
): Promise<boolean> {
  let finalPath: string | null;
  try {
    finalPath = resolveRawSizesPath(manifestSha256, options);
  } catch {
    return false;
  }
  if (!finalPath) return false;
  try {
    await fs.unlink(finalPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
