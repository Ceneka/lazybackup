/**
 * Pack and pack-index format helpers for the dedup chunk store.
 *
 * A pack is a plain file whose name is `<sha256>.pack` containing stored chunk
 * blobs (each an independent gzip member or an age file) concatenated back to
 * back. Each pack has exactly one JSON index (`index/<packId>.idx`, or
 * `index/<packId>.idx.age` for an encrypted store) mapping chunk ids to
 * `[offset, length]` ranges in the pack. The index is strict JSON with
 * contiguous non-overlapping entries covering the whole pack.
 */
import { z } from 'zod';
import { MAX_STORED_CHUNK_BYTES } from './manifest';

export const PACKS_DIR = 'packs';
export const INDEX_DIR = 'index';

export const PACK_INDEX_FORMAT = 'lazybackup-chunk-index';
export const PACK_INDEX_VERSION = 1 as const;
export const CHUNK_INDEX_FORMAT = PACK_INDEX_FORMAT;
export const CHUNK_INDEX_VERSION = PACK_INDEX_VERSION;

/** Index limits protect landing/restore/GC from a compromised destination. */
export const MAX_INDEX_ENTRIES = 65_536;
export const MAX_INDEX_BYTES = 8 * 1024 * 1024; // 8 MiB
/** Sanity/read cap for pack files. */
export const MAX_PACK_BYTES = 64 * 1024 * 1024; // 64 MiB
/** Packs are sealed once they reach this size (target + at most one blob). */
export const PACK_TARGET_BYTES = 16 * 1024 * 1024; // 16 MiB

export type PackIndexEncryption = 'none' | 'age';

const HEX64_RE = /^[0-9a-f]{64}$/;
const PACK_FILE_RE = /^([0-9a-f]{64})\.pack$/;
const INDEX_FILE_RE = /^([0-9a-f]{64})\.idx(\.age)?$/;
const TEMP_FILE_RE = /^\.tmp-[A-Za-z0-9._-]+$/;

export function assertPackId(packId: string): string {
  if (typeof packId !== 'string' || !HEX64_RE.test(packId)) {
    throw new Error(`Invalid pack id: ${JSON.stringify(packId)}`);
  }
  return packId;
}

export function packFileName(packId: string): string {
  return `${assertPackId(packId)}.pack`;
}

/** True for a plain `<packId>.pack` file name (no directory part). */
export function isSafePackFileName(name: string): boolean {
  return PACK_FILE_RE.test(name);
}

export function packIdFromPackFileName(name: string): string | null {
  const match = PACK_FILE_RE.exec(name);
  return match ? match[1]! : null;
}

/** `index/<packId>.idx` (plain) or `index/<packId>.idx.age` (encrypted). */
export function indexFileName(packId: string, encrypted: boolean): string {
  assertPackId(packId);
  return `${packId}.idx${encrypted ? '.age' : ''}`;
}

export function isSafeIndexName(name: string): boolean {
  return INDEX_FILE_RE.test(name);
}

export function assertSafeIndexName(name: string): string {
  if (typeof name !== 'string' || !INDEX_FILE_RE.test(name)) {
    throw new Error(`Invalid chunk index name: ${JSON.stringify(name)}`);
  }
  return name;
}

export function isEncryptedIndexName(name: string): boolean {
  return isSafeIndexName(name) && name.endsWith('.idx.age');
}

export function packIdFromIndexName(name: string): string | null {
  const match = INDEX_FILE_RE.exec(name);
  return match ? match[1]! : null;
}

export function indexEncryptionFromName(name: string): PackIndexEncryption | null {
  const match = INDEX_FILE_RE.exec(name);
  if (!match) return null;
  return match[2] ? 'age' : 'none';
}

/** Store temp files use `<dir>/.tmp-<rand>` and are never listed. */
export function isStoreTempFileName(name: string): boolean {
  return TEMP_FILE_RE.test(name);
}

export type PackRange = { offset: number; length: number };

/**
 * Validate a batched range read: every range must be positive and fit in a
 * pack, and the whole batch is capped at MAX_PACK_BYTES. Returns total bytes.
 */
export function assertPackRanges(ranges: readonly PackRange[]): number {
  if (!Array.isArray(ranges)) {
    throw new Error('Pack range request must be an array');
  }
  let total = 0;
  for (const range of ranges) {
    if (!range || typeof range !== 'object') {
      throw new Error('Invalid pack range request entry');
    }
    const { offset, length } = range;
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error(`Invalid pack range offset: ${JSON.stringify(offset)}`);
    }
    if (!Number.isInteger(length) || length < 1) {
      throw new Error(`Invalid pack range length: ${JSON.stringify(length)}`);
    }
    if (length > MAX_PACK_BYTES) {
      throw new Error(
        `Pack range length ${length} exceeds maximum of ${MAX_PACK_BYTES} bytes`
      );
    }
    if (offset + length > MAX_PACK_BYTES) {
      throw new Error(
        `Pack range ${offset}+${length} exceeds maximum pack size of ${MAX_PACK_BYTES} bytes`
      );
    }
    total += length;
    if (total > MAX_PACK_BYTES) {
      throw new Error(
        `Pack range batch exceeds maximum of ${MAX_PACK_BYTES} bytes`
      );
    }
  }
  return total;
}

const hex64Schema = z.string().regex(HEX64_RE, 'Expected a lowercase 64-character hex id');

const indexEntrySchema = z.tuple([
  hex64Schema,
  z.number().int().nonnegative(),
  z.number().int().min(1).max(MAX_STORED_CHUNK_BYTES),
]);

export const packIndexSchema = z
  .strictObject({
    format: z.literal(PACK_INDEX_FORMAT),
    version: z.literal(PACK_INDEX_VERSION),
    pack: hex64Schema,
    packSize: z.number().int().min(1).max(MAX_PACK_BYTES),
    encryption: z.union([z.literal('none'), z.literal('age')]),
    chunks: z.array(indexEntrySchema).min(1).max(MAX_INDEX_ENTRIES),
  })
  .superRefine((index, ctx) => {
    const seen = new Set<string>();
    let expectedOffset = 0;
    for (let i = 0; i < index.chunks.length; i += 1) {
      const [id, offset, length] = index.chunks[i]!;
      if (seen.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['chunks', i, 0],
          message: `duplicate chunk id ${id}`,
        });
      }
      seen.add(id);
      if (offset !== expectedOffset) {
        ctx.addIssue({
          code: 'custom',
          path: ['chunks', i, 1],
          message: `offsets are not contiguous: entry ${i} has offset ${offset}, expected ${expectedOffset}`,
        });
      }
      expectedOffset = offset + length;
    }
    if (expectedOffset !== index.packSize) {
      ctx.addIssue({
        code: 'custom',
        path: ['packSize'],
        message: `packSize ${index.packSize} does not match the last chunk end ${expectedOffset}`,
      });
    }
  });

export type ChunkIndex = z.infer<typeof packIndexSchema>;
export type ChunkIndexEntry = ChunkIndex['chunks'][number];

const INDEX_KEYS = ['format', 'version', 'pack', 'packSize', 'encryption', 'chunks'] as const;

function isStrictInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
}

/**
 * Allocation-light check of a `JSON.parse` result against {@link packIndexSchema}.
 * It never accepts anything the schema refuses (it is stricter on a few
 * impossible-in-practice inputs, which then go through the schema); a
 * differential test pins that. Zod copies every entry and dominated index
 * scans of large stores.
 */
export function isValidPackIndexFast(raw: unknown): raw is ChunkIndex {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (Object.getPrototypeOf(raw) !== Object.prototype) return false;
  const object = raw as Record<string, unknown>;
  if (Object.keys(object).length !== INDEX_KEYS.length) return false;
  for (const key of INDEX_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) return false;
  }
  if (object.format !== PACK_INDEX_FORMAT || object.version !== PACK_INDEX_VERSION) return false;
  if (typeof object.pack !== 'string' || !HEX64_RE.test(object.pack)) return false;
  const packSize = object.packSize;
  if (!isStrictInteger(packSize) || packSize < 1 || packSize > MAX_PACK_BYTES) return false;
  if (object.encryption !== 'none' && object.encryption !== 'age') return false;
  const chunks = object.chunks;
  if (!Array.isArray(chunks) || chunks.length < 1 || chunks.length > MAX_INDEX_ENTRIES) {
    return false;
  }
  const seen = new Set<string>();
  let expectedOffset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const entry: unknown = chunks[i];
    if (!Array.isArray(entry) || entry.length !== 3) return false;
    const id: unknown = entry[0];
    const offset: unknown = entry[1];
    const length: unknown = entry[2];
    if (typeof id !== 'string' || !HEX64_RE.test(id)) return false;
    if (!isStrictInteger(offset) || offset !== expectedOffset) return false;
    if (!isStrictInteger(length) || length < 1 || length > MAX_STORED_CHUNK_BYTES) return false;
    if (seen.has(id)) return false;
    seen.add(id);
    expectedOffset = offset + length;
  }
  return expectedOffset === packSize;
}

export type ParseChunkIndexOptions = {
  /** Expected pack id (from the index file name). */
  packId: string;
  /** Expected encryption (`none` for `.idx`, `age` for `.idx.age`). */
  encryption: PackIndexEncryption;
};

export function parseChunkIndex(
  input: Uint8Array | string,
  options: ParseChunkIndexOptions
): ChunkIndex {
  const byteLength =
    typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : input.byteLength;
  if (byteLength > MAX_INDEX_BYTES) {
    throw new Error(
      `Invalid chunk index: exceeds maximum size of ${MAX_INDEX_BYTES} bytes`
    );
  }
  let raw: unknown;
  try {
    const text =
      typeof input === 'string'
        ? input
        : new TextDecoder('utf-8', { fatal: true }).decode(input);
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid chunk index JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { chunks?: unknown }).chunks)) {
    const count = (raw as { chunks: unknown[] }).chunks.length;
    if (count > MAX_INDEX_ENTRIES) {
      throw new Error(
        `Invalid chunk index: too many entries (${count}; limit ${MAX_INDEX_ENTRIES})`
      );
    }
  }
  let index: ChunkIndex;
  if (isValidPackIndexFast(raw)) {
    index = raw;
  } else {
    // The schema decides (and words the error) whenever the fast check refuses.
    const result = packIndexSchema.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid chunk index: ${issues}`);
    }
    index = result.data;
  }
  if (index.pack !== options.packId) {
    throw new Error(
      `Invalid chunk index: pack ${index.pack} does not match file name pack id ${options.packId}`
    );
  }
  if (index.encryption !== options.encryption) {
    throw new Error(
      `Invalid chunk index: encryption "${index.encryption}" does not match suffix "${options.encryption}"`
    );
  }
  return index;
}

export function serializeChunkIndex(index: ChunkIndex): Buffer {
  const parsed = packIndexSchema.parse(index);
  const bytes = Buffer.from(JSON.stringify(parsed), 'utf8');
  if (bytes.byteLength > MAX_INDEX_BYTES) {
    throw new Error(
      `Invalid chunk index: exceeds maximum size of ${MAX_INDEX_BYTES} bytes`
    );
  }
  return bytes;
}

/** Aliases matching the chunk-index naming used by older callers/tests. */
export const chunkIndexSchema = packIndexSchema;
export const parsePackIndex = parseChunkIndex;
export const serializePackIndex = serializeChunkIndex;
