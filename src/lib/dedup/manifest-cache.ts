/**
 * Local cache entry format for remote (S3/SSH) chunk manifests.
 *
 * Chunk GC needs, for every retained manifest, only the chunk ids it keeps
 * alive. Re-downloading and JSON-parsing every manifest after every run costs
 * ~0.05% of each retained archive per run, so the index cache
 * (`index-cache.ts`) keeps one small binary file per manifest under
 * `<destination cache dir>/manifests/`:
 *
 *   offset  size  field
 *        0     8  magic `LBMFIDS1`
 *        8     8  manifest byte size (u64 LE)
 *       16    32  sha256 of the manifest bytes
 *       48     4  chunk id count (u32 LE)
 *       52     1  flags (bit 0: the manifest's `store` resolves to this store)
 *       53     1  reserved (0)
 *       54     2  rel path byte length L (u16 LE)
 *       56     L  manifest rel path (UTF-8)
 *     56+L  32*n  raw 32-byte chunk ids, manifest order (n = 0 unless bit 0)
 *      end    32  sha256 of every preceding byte
 *
 * The trailing checksum covers the flags and every id, so a flipped bit can
 * never drop a live id (which would let GC delete a referenced pack): any
 * mismatch is a corrupt entry, dropped and re-read from the store. This is a
 * local, disposable cache, never part of the frozen destination format.
 */
import { createHash } from 'crypto';
import fs from 'fs/promises';
import { CHUNK_ID_BYTES, hexToChunkId } from './chunk-table';
import {
  MAX_MANIFEST_BYTES,
  MAX_MANIFEST_CHUNKS,
  manifestStoreResolvesToStore,
  parseChunkManifest,
} from './manifest';

/** Subdirectory of a destination's index cache dir holding manifest entries. */
export const MANIFEST_CACHE_SUBDIR = 'manifests';
export const MANIFEST_CACHE_MAGIC = 'LBMFIDS1';

const MAGIC_BYTES = Buffer.from(MANIFEST_CACHE_MAGIC, 'ascii');
const FIXED_HEADER_BYTES = 56;
const TRAILER_BYTES = 32;
const MAX_REL_PATH_BYTES = 0xffff;
const FLAG_RESOLVES = 1;

/** Largest possible entry (used as the read cap). */
export const MAX_MANIFEST_CACHE_ENTRY_BYTES =
  FIXED_HEADER_BYTES + MAX_REL_PATH_BYTES + MAX_MANIFEST_CHUNKS * CHUNK_ID_BYTES + TRAILER_BYTES;

export type ManifestCacheEntry = {
  relPath: string;
  manifestSize: number;
  /** Lowercase hex sha256 of the manifest bytes. */
  manifestSha256: string;
  /** Whether the manifest's `store` field resolves to this chunk store. */
  resolves: boolean;
  /** Concatenated 32-byte chunk ids (empty unless `resolves`). */
  ids: Uint8Array;
};

/** File name stem of a manifest's entry (rel paths contain `/`). */
export function manifestCacheStem(relPath: string): string {
  return createHash('sha256').update(relPath, 'utf8').digest('hex').slice(0, 40);
}

function assertEncodable(entry: ManifestCacheEntry): Buffer {
  const relBytes = Buffer.from(entry.relPath, 'utf8');
  if (relBytes.byteLength === 0 || relBytes.byteLength > MAX_REL_PATH_BYTES) {
    throw new Error('Manifest cache entry: invalid rel path length');
  }
  if (
    !Number.isSafeInteger(entry.manifestSize) ||
    entry.manifestSize < 0 ||
    entry.manifestSize > MAX_MANIFEST_BYTES
  ) {
    throw new Error('Manifest cache entry: invalid manifest size');
  }
  if (!/^[0-9a-f]{64}$/.test(entry.manifestSha256)) {
    throw new Error('Manifest cache entry: invalid manifest sha256');
  }
  if (entry.ids.byteLength % CHUNK_ID_BYTES !== 0) {
    throw new Error('Manifest cache entry: ids are not a multiple of 32 bytes');
  }
  const count = entry.ids.byteLength / CHUNK_ID_BYTES;
  if (count > MAX_MANIFEST_CHUNKS) {
    throw new Error('Manifest cache entry: too many chunk ids');
  }
  if (!entry.resolves && count !== 0) {
    throw new Error('Manifest cache entry: ids stored for a manifest of another store');
  }
  return relBytes;
}

function encodeHeader(entry: ManifestCacheEntry, relBytes: Buffer): Buffer {
  const header = Buffer.alloc(FIXED_HEADER_BYTES + relBytes.byteLength);
  MAGIC_BYTES.copy(header, 0);
  header.writeBigUInt64LE(BigInt(entry.manifestSize), 8);
  Buffer.from(entry.manifestSha256, 'hex').copy(header, 16);
  header.writeUInt32LE(entry.ids.byteLength / CHUNK_ID_BYTES, 48);
  header.writeUInt8(entry.resolves ? FLAG_RESOLVES : 0, 52);
  header.writeUInt8(0, 53);
  header.writeUInt16LE(relBytes.byteLength, 54);
  relBytes.copy(header, FIXED_HEADER_BYTES);
  return header;
}

/** Encode an entry in memory (tests and small entries). */
export function encodeManifestCacheEntry(entry: ManifestCacheEntry): Buffer {
  const header = encodeHeader(entry, assertEncodable(entry));
  const ids = Buffer.from(entry.ids.buffer, entry.ids.byteOffset, entry.ids.byteLength);
  const trailer = createHash('sha256').update(header).update(ids).digest();
  return Buffer.concat([header, ids, trailer]);
}

async function writeAll(handle: fs.FileHandle, bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset);
    if (bytesWritten <= 0) throw new Error('Manifest cache entry: short write');
    offset += bytesWritten;
  }
}

/**
 * Write an entry to a new file (`wx`, 0600) without concatenating the ids
 * into a second buffer. The caller renames it into place.
 */
export async function writeManifestCacheEntryFile(
  filePath: string,
  entry: ManifestCacheEntry
): Promise<void> {
  const header = encodeHeader(entry, assertEncodable(entry));
  const trailer = createHash('sha256').update(header).update(entry.ids).digest();
  const handle = await fs.open(filePath, 'wx', 0o600);
  try {
    await writeAll(handle, header);
    await writeAll(handle, entry.ids);
    await writeAll(handle, trailer);
  } finally {
    await handle.close();
  }
}

/**
 * Decode and verify an entry against what the current listing expects.
 * Throws on any mismatch (bad magic, length, checksum, rel path or size).
 */
export function decodeManifestCacheEntry(
  bytes: Uint8Array,
  expected: { relPath: string; manifestSize: number }
): ManifestCacheEntry {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.byteLength < FIXED_HEADER_BYTES + TRAILER_BYTES) {
    throw new Error('Manifest cache entry is truncated');
  }
  if (!buf.subarray(0, MAGIC_BYTES.byteLength).equals(MAGIC_BYTES)) {
    throw new Error('Manifest cache entry has a bad magic');
  }
  const relLength = buf.readUInt16LE(54);
  const count = buf.readUInt32LE(48);
  const idsStart = FIXED_HEADER_BYTES + relLength;
  const idsBytes = count * CHUNK_ID_BYTES;
  if (count > MAX_MANIFEST_CHUNKS || buf.byteLength !== idsStart + idsBytes + TRAILER_BYTES) {
    throw new Error('Manifest cache entry length does not match its chunk count');
  }
  const bodyEnd = buf.byteLength - TRAILER_BYTES;
  const digest = createHash('sha256').update(buf.subarray(0, bodyEnd)).digest();
  if (!digest.equals(buf.subarray(bodyEnd))) {
    throw new Error('Manifest cache entry checksum mismatch');
  }
  const flags = buf.readUInt8(52);
  if ((flags & ~FLAG_RESOLVES) !== 0 || buf.readUInt8(53) !== 0) {
    throw new Error('Manifest cache entry has unknown flags');
  }
  const resolves = (flags & FLAG_RESOLVES) !== 0;
  if (!resolves && count !== 0) {
    throw new Error('Manifest cache entry stores ids for a manifest of another store');
  }
  const relPath = buf.subarray(FIXED_HEADER_BYTES, idsStart).toString('utf8');
  if (relPath !== expected.relPath) {
    throw new Error('Manifest cache entry belongs to another manifest');
  }
  const manifestSize = Number(buf.readBigUInt64LE(8));
  if (manifestSize !== expected.manifestSize) {
    throw new Error('Manifest cache entry does not match the listed manifest size');
  }
  return {
    relPath,
    manifestSize,
    manifestSha256: buf.subarray(16, 48).toString('hex'),
    resolves,
    ids: buf.subarray(idsStart, idsStart + idsBytes),
  };
}

/**
 * Parse manifest bytes into the entry GC needs: the same size cap, schema
 * (`parseChunkManifest`) and `store` rule (`manifestStoreResolvesToStore`)
 * chunk GC always applied. Throws on anything GC must treat as unreadable.
 */
export function manifestCacheEntryFromBytes(
  relPath: string,
  bytes: Uint8Array
): ManifestCacheEntry {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Chunk manifest ${relPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
    );
  }
  const manifest = parseChunkManifest(bytes);
  const resolves = manifestStoreResolvesToStore(relPath, manifest.store);
  let ids: Uint8Array = new Uint8Array(0);
  if (resolves) {
    ids = new Uint8Array(manifest.chunks.length * CHUNK_ID_BYTES);
    for (let i = 0; i < manifest.chunks.length; i += 1) {
      if (!hexToChunkId(manifest.chunks[i]!, ids, i * CHUNK_ID_BYTES)) {
        throw new Error(`Invalid chunk id: ${JSON.stringify(manifest.chunks[i])}`);
      }
    }
  }
  return {
    relPath,
    manifestSize: bytes.byteLength,
    manifestSha256: createHash('sha256').update(bytes).digest('hex'),
    resolves,
    ids,
  };
}
