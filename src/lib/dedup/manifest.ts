/**
 * Chunked artifact manifest (format v2) and path helpers.
 *
 * Layout at a destination base:
 *   <base>/.lazybackup-chunks/packs/<packId>.pack          packed chunk blobs
 *   <base>/.lazybackup-chunks/index/<packId>.idx[.age]     pack index JSON
 *   <base>/<archive>.chunks.json                           manifest (unversioned destination)
 *   <base>/<version>/<archive>.chunks.json                 manifest (versioned destination)
 *
 * Chunk ids in the manifest are resolved to pack ranges through the per-pack
 * indexes. The manifest is strict JSON: unknown fields, unknown versions and
 * unsafe paths are rejected. With age encryption the chunk ids stay in clear
 * as keyed HMACs while content hash and raw size are sealed; the pack indexes
 * are age-encrypted too because offsets/lengths reveal chunk boundaries.
 */
import { z } from 'zod';
import { CHUNKER_TAR_MEMBER_V1, CHUNKER_V1 } from './chunker';
import { CHUNK_MANIFEST_SUFFIX } from './suffix';

export { CHUNK_MANIFEST_SUFFIX, stripChunkManifestSuffix } from './suffix';

export const CHUNK_STORE_DIR = '.lazybackup-chunks';
export const CHUNK_MANIFEST_FORMAT = 'lazybackup-chunks';
export const CHUNK_MANIFEST_VERSION = 2 as const;

/** Hard limits protecting restore/GC from a compromised destination. */
export const MAX_MANIFEST_BYTES = 512 * 1024 * 1024; // 512 MiB
export const MAX_MANIFEST_CHUNKS = 4_194_304;
/** Compressed/encrypted stored chunk cap (a 512 KiB raw chunk is far below). */
export const MAX_STORED_CHUNK_BYTES = 2 * CHUNKER_V1.max;
/** Age sealed metadata is a tiny JSON blob; keep a generous but finite cap. */
export const MAX_SEALED_METADATA_CHARS = 64 * 1024;

const HEX64_RE = /^[0-9a-f]{64}$/;
const UNSAFE_NAME_CHARS_RE = /[\0\r\n\\/]/;

function isSafeManifestBaseName(name: string): boolean {
  return (
    typeof name === 'string' &&
    name.length > CHUNK_MANIFEST_SUFFIX.length &&
    name.endsWith(CHUNK_MANIFEST_SUFFIX) &&
    !UNSAFE_NAME_CHARS_RE.test(name)
  );
}

/** True for a plain `<x>.chunks.json` file name (no directory part). */
export function isChunkManifestName(name: string): boolean {
  return isSafeManifestBaseName(name);
}

/** `mydb.sql.gz` → `mydb.sql.gz.chunks.json`. */
export function chunkManifestName(archiveName: string): string {
  assertSafeArchiveName(archiveName);
  return `${archiveName}${CHUNK_MANIFEST_SUFFIX}`;
}

/** `mydb.sql.gz.chunks.json` → `mydb.sql.gz`. Throws if not a manifest file name. */
export function archiveNameFromManifestName(name: string): string {
  if (!isChunkManifestName(name)) {
    throw new Error(`Invalid chunk manifest name: ${name}`);
  }
  return name.slice(0, -CHUNK_MANIFEST_SUFFIX.length);
}

/** Archive names must stay a plain file name: materialize joins them into a path. */
export function assertSafeArchiveName(archiveName: string): string {
  if (
    typeof archiveName !== 'string' ||
    archiveName.length === 0 ||
    archiveName === '.' ||
    archiveName === '..' ||
    UNSAFE_NAME_CHARS_RE.test(archiveName)
  ) {
    throw new Error(`Invalid archive name: ${JSON.stringify(archiveName)}`);
  }
  return archiveName;
}

/**
 * Store path relative to the manifest's directory. Manifests live at the base
 * (`.lazybackup-chunks`) or in one version folder (`../.lazybackup-chunks`).
 */
export function isSafeChunkStoreRelPath(store: string): boolean {
  return store === CHUNK_STORE_DIR || store === `../${CHUNK_STORE_DIR}`;
}

/**
 * Validate a manifest path relative to the destination base: 1 or 2 safe
 * POSIX path segments whose basename is a manifest file name.
 */
export function assertSafeManifestRelPath(relPath: string): string {
  if (
    typeof relPath !== 'string' ||
    relPath.length === 0 ||
    relPath.startsWith('/') ||
    /[\0\r\n\\]/.test(relPath)
  ) {
    throw new Error(`Invalid chunk manifest path: ${JSON.stringify(relPath)}`);
  }
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Invalid chunk manifest path: ${JSON.stringify(relPath)}`);
    }
  }
  if (!isChunkManifestName(segments[segments.length - 1]!)) {
    throw new Error(`Invalid chunk manifest path: ${JSON.stringify(relPath)}`);
  }
  return relPath;
}

export function assertChunkId(id: string): string {
  if (typeof id !== 'string' || !HEX64_RE.test(id)) {
    throw new Error(`Invalid chunk id: ${JSON.stringify(id)}`);
  }
  return id;
}

/** `store` field for a manifest at `manifestRelPath` (relative to the base). */
export function chunkStoreRelPathForManifest(manifestRelPath: string): string {
  assertSafeManifestRelPath(manifestRelPath);
  const depth = manifestRelPath.split('/').length - 1;
  if (depth > 1) {
    throw new Error(
      `Unsupported chunk manifest location: ${JSON.stringify(manifestRelPath)}`
    );
  }
  return depth === 0 ? CHUNK_STORE_DIR : `../${CHUNK_STORE_DIR}`;
}

/**
 * True when a manifest at `manifestRelPath` has the matching `store` field:
 * a base manifest (1 path segment) must use `.lazybackup-chunks` and a
 * version-folder manifest (2 segments) must use `../.lazybackup-chunks`.
 */
export function manifestStoreResolvesToStore(
  manifestRelPath: string,
  storeField: string
): boolean {
  if (!isSafeChunkStoreRelPath(storeField)) return false;
  if (
    typeof manifestRelPath !== 'string' ||
    !manifestRelPath ||
    manifestRelPath.startsWith('/') ||
    /[\0\r\n\\]/.test(manifestRelPath)
  ) {
    return false;
  }
  const segments = manifestRelPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return false;
  }
  if (segments.length === 1) return storeField === CHUNK_STORE_DIR;
  if (segments.length === 2) return storeField === `../${CHUNK_STORE_DIR}`;
  return false;
}

/** Reject manifests with more chunks than restore is allowed to reference. */
export function assertManifestChunkCount(count: number): void {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`Invalid chunk manifest chunk count: ${count}`);
  }
  if (count > MAX_MANIFEST_CHUNKS) {
    throw new Error(
      `Invalid chunk manifest: too many chunks (${count}; limit ${MAX_MANIFEST_CHUNKS})`
    );
  }
}

const hex64Schema = z.string().regex(HEX64_RE, 'Expected a lowercase 64-character hex id');

const chunkerSchema = z.union([
  z.strictObject({
    algorithm: z.literal(CHUNKER_V1.algorithm),
    min: z.literal(CHUNKER_V1.min),
    avg: z.literal(CHUNKER_V1.avg),
    max: z.literal(CHUNKER_V1.max),
  }),
  z.strictObject({
    algorithm: z.literal(CHUNKER_TAR_MEMBER_V1.algorithm),
    min: z.literal(CHUNKER_TAR_MEMBER_V1.min),
    avg: z.literal(CHUNKER_TAR_MEMBER_V1.avg),
    max: z.literal(CHUNKER_TAR_MEMBER_V1.max),
  }),
]);

const baseManifestShape = {
  format: z.literal(CHUNK_MANIFEST_FORMAT),
  version: z.literal(CHUNK_MANIFEST_VERSION),
  createdAt: z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid ISO timestamp'),
  archive: z.string().refine((value) => {
    try {
      assertSafeArchiveName(value);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid archive name'),
  encoding: z.literal('gzip-members'),
  encryption: z.union([z.literal('age'), z.null()]),
  chunker: chunkerSchema,
  packs: z.array(hex64Schema).min(1).max(MAX_MANIFEST_CHUNKS),
  store: z
    .string()
    .refine(isSafeChunkStoreRelPath, 'Unsafe chunk store path'),
  chunks: z.array(hex64Schema).min(1).max(MAX_MANIFEST_CHUNKS),
};

export const chunkManifestSchema = z
  .strictObject({
    ...baseManifestShape,
    rawSize: z.number().int().nonnegative().optional(),
    contentSha256: hex64Schema.optional(),
    sealed: z.string().min(1).max(MAX_SEALED_METADATA_CHARS).optional(),
  })
  .superRefine((manifest, ctx) => {
    for (let i = 1; i < manifest.packs.length; i += 1) {
      if (manifest.packs[i]! <= manifest.packs[i - 1]!) {
        ctx.addIssue({
          code: 'custom',
          path: ['packs', i],
          message: 'packs must be sorted ascending and unique',
        });
        break;
      }
    }
    if (manifest.packs.length > manifest.chunks.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['packs'],
        message: 'packs cannot have more entries than chunks',
      });
    }
    if (manifest.encryption === 'age') {
      if (manifest.rawSize !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['rawSize'], message: 'rawSize is sealed when encryption is "age"' });
      }
      if (manifest.contentSha256 !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentSha256'],
          message: 'contentSha256 is sealed when encryption is "age"',
        });
      }
      if (!manifest.sealed) {
        ctx.addIssue({ code: 'custom', path: ['sealed'], message: 'sealed payload is required when encryption is "age"' });
      } else if (!isBase64(manifest.sealed)) {
        ctx.addIssue({ code: 'custom', path: ['sealed'], message: 'sealed must be valid base64' });
      }
    } else {
      if (manifest.rawSize === undefined) {
        ctx.addIssue({ code: 'custom', path: ['rawSize'], message: 'rawSize is required when unencrypted' });
      }
      if (manifest.contentSha256 === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['contentSha256'],
          message: 'contentSha256 is required when unencrypted',
        });
      }
      if (manifest.sealed !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['sealed'], message: 'sealed is only allowed when encryption is "age"' });
      }
    }
  });

export type ChunkManifest = z.infer<typeof chunkManifestSchema>;

export const sealedChunkMetadataSchema = z.strictObject({
  contentSha256: hex64Schema,
  rawSize: z.number().int().nonnegative(),
});

export type SealedChunkMetadata = z.infer<typeof sealedChunkMetadataSchema>;

function isBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return Buffer.from(value, 'base64').toString('base64') === value;
}

export function parseChunkManifest(input: Uint8Array | string): ChunkManifest {
  const byteLength =
    typeof input === 'string' ? Buffer.byteLength(input, 'utf8') : input.byteLength;
  if (byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Invalid chunk manifest: exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
    );
  }
  let raw: unknown;
  const text =
    typeof input === 'string'
      ? input
      : new TextDecoder('utf-8', { fatal: true }).decode(input);
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid chunk manifest JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { chunks?: unknown }).chunks)) {
    assertManifestChunkCount((raw as { chunks: unknown[] }).chunks.length);
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { packs?: unknown }).packs)) {
    const count = (raw as { packs: unknown[] }).packs.length;
    if (count > MAX_MANIFEST_CHUNKS) {
      throw new Error(
        `Invalid chunk manifest: too many packs (${count}; limit ${MAX_MANIFEST_CHUNKS})`
      );
    }
  }
  const fast = parseChunkManifestFast(raw);
  if (fast) return fast;
  // The schema decides (and words the error) whenever the fast path refuses.
  const result = chunkManifestSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid chunk manifest: ${issues}`);
  }
  return result.data;
}

/**
 * Same result as `chunkManifestSchema.safeParse(raw)` when it returns a
 * manifest, without running Zod over millions of chunk ids: the ids are
 * checked here and the schema validates every other field against a short
 * prefix of `chunks` that keeps the `packs.length <= chunks.length` rule
 * intact. Returns null whenever anything fails, so the caller's full schema
 * parse produces the exact error. A differential test pins the equivalence.
 */
function parseChunkManifestFast(raw: unknown): ChunkManifest | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (Object.getPrototypeOf(raw) !== Object.prototype) return null;
  const object = raw as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(object, 'chunks')) return null;
  if (!Object.prototype.hasOwnProperty.call(object, 'packs')) return null;
  const chunks = object.chunks;
  const packs = object.packs;
  if (!Array.isArray(chunks) || chunks.length < 1 || chunks.length > MAX_MANIFEST_CHUNKS) {
    return null;
  }
  if (!Array.isArray(packs) || packs.length > chunks.length) return null;
  for (let i = 0; i < chunks.length; i += 1) {
    const id: unknown = chunks[i];
    if (typeof id !== 'string' || !HEX64_RE.test(id)) return null;
  }
  const prefix = chunks.slice(0, Math.max(1, packs.length));
  const result = chunkManifestSchema.safeParse({ ...object, chunks: prefix });
  if (!result.success) return null;
  // Same key position as the schema output (the key already exists).
  result.data.chunks = chunks as string[];
  return result.data;
}

export function serializeChunkManifest(manifest: ChunkManifest): Buffer {
  const parsed = chunkManifestSchema.parse(manifest);
  // No trailing newline: SSH manifest reads return exact bytes via the binary
  // stream path, and a stable serialization keeps the manifest sha verifiable.
  return Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
}

/** Ordered chunk ids for {@link serializeChunkManifestFromIds} (no string per id). */
export type ChunkManifestIdSource = {
  count: number;
  hexAt(index: number): string;
  /** Write the 64 lowercase hex characters of id `index` into `out[offset..]`. */
  writeHexAt(index: number, out: Uint8Array, offset: number): void;
};

/** Manifest without its `chunks` list: what long-lived restore state keeps. */
export type ChunkManifestSummary = Omit<ChunkManifest, 'chunks'> & { chunkCount: number };

export function summarizeChunkManifest(manifest: ChunkManifest): ChunkManifestSummary {
  const { chunks, ...rest } = manifest;
  return { ...rest, chunkCount: chunks.length };
}

const MANIFEST_ID_LINE_BYTES = 4 + 1 + 64 + 1; // `    "<hex>"`
const MANIFEST_ID_SEPARATOR_BYTES = 2; // `,\n`

/**
 * Byte-identical to `serializeChunkManifest({ ...header, chunks })`, but the
 * ids are written straight into the output buffer: no `string[]` of ids and no
 * schema copy of millions of entries. Every header field goes through the
 * same schema (with a short id prefix that keeps the packs/chunks length rule).
 */
export function serializeChunkManifestFromIds(
  header: Omit<ChunkManifest, 'chunks'>,
  ids: ChunkManifestIdSource
): Buffer {
  const count = ids.count;
  if (!Number.isInteger(count) || count < 1 || count > MAX_MANIFEST_CHUNKS) {
    assertManifestChunkCount(count);
    // count === 0: the schema reports the empty list like serializeChunkManifest.
    chunkManifestSchema.parse({ ...header, chunks: [] });
    throw new Error(`Invalid chunk manifest chunk count: ${count}`);
  }
  const packCount = Array.isArray(header.packs) ? header.packs.length : 0;
  const prefixLength = Math.min(count, Math.max(1, packCount));
  const prefixIds: string[] = [];
  for (let i = 0; i < prefixLength; i += 1) prefixIds.push(ids.hexAt(i));
  const parsed = chunkManifestSchema.parse({ ...header, chunks: prefixIds });
  const firstId = prefixIds[0]!;
  parsed.chunks = [firstId];
  const text = JSON.stringify(parsed, null, 2);
  const marker = `"chunks": [\n    "${firstId}"\n  ]`;
  const at = text.indexOf(marker);
  if (at < 0 || text.indexOf(marker, at + 1) >= 0) {
    throw new Error('Internal error: cannot locate the chunk list in the manifest');
  }
  const head = Buffer.from(`${text.slice(0, at)}"chunks": [\n`, 'utf8');
  const tail = Buffer.from(`\n  ]${text.slice(at + marker.length)}`, 'utf8');
  const bodyLength =
    count * MANIFEST_ID_LINE_BYTES + (count - 1) * MANIFEST_ID_SEPARATOR_BYTES;
  const out = Buffer.allocUnsafe(head.length + bodyLength + tail.length);
  head.copy(out, 0);
  let offset = head.length;
  for (let i = 0; i < count; i += 1) {
    if (i > 0) {
      out[offset] = 0x2c; // ,
      out[offset + 1] = 0x0a; // \n
      offset += 2;
    }
    out[offset] = 0x20;
    out[offset + 1] = 0x20;
    out[offset + 2] = 0x20;
    out[offset + 3] = 0x20;
    out[offset + 4] = 0x22; // "
    ids.writeHexAt(i, out, offset + 5);
    out[offset + 69] = 0x22;
    offset += MANIFEST_ID_LINE_BYTES;
  }
  tail.copy(out, offset);
  return out;
}

export function parseSealedChunkMetadata(input: Uint8Array | string): SealedChunkMetadata {
  let raw: unknown;
  const text =
    typeof input === 'string'
      ? input
      : new TextDecoder('utf-8', { fatal: true }).decode(input);
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid sealed chunk metadata JSON: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const result = sealedChunkMetadataSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid sealed chunk metadata: ${issues}`);
  }
  return result.data;
}

export function serializeSealedChunkMetadata(metadata: SealedChunkMetadata): Buffer {
  const parsed = sealedChunkMetadataSchema.parse(metadata);
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}
