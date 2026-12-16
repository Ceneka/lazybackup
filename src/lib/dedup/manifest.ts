/**
 * Chunked artifact manifest (format v1) and path helpers.
 *
 * Layout at a destination base:
 *   <base>/.lazybackup-chunks/ab/<id>.gz[.age]   chunks
 *   <base>/<archive>.chunks.json                 manifest (unversioned destination)
 *   <base>/<version>/<archive>.chunks.json       manifest (versioned destination)
 *   <base>/.lazybackup-chunks/.incoming-<rand>/   SSH upload staging (transient)
 *
 * The manifest is strict JSON: unknown fields, unknown versions and unsafe
 * paths are rejected. With age encryption the chunk ids stay in clear (HMAC
 * ids so GC can run without keys) while content hash and raw size are sealed.
 */
import path from 'path';
import { z } from 'zod';
import { CHUNKER_V1 } from './chunker';
import { CHUNK_MANIFEST_SUFFIX } from './suffix';

export { CHUNK_MANIFEST_SUFFIX, stripChunkManifestSuffix } from './suffix';

export const CHUNK_STORE_DIR = '.lazybackup-chunks';
export const CHUNK_MANIFEST_FORMAT = 'lazybackup-chunks';
export const CHUNK_MANIFEST_VERSION = 1 as const;

const HEX64_RE = /^[0-9a-f]{64}$/;
const CHUNK_FILE_RE = /^([0-9a-f]{2})\/([0-9a-f]{64})\.gz(\.age)?$/;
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
 * Store path relative to the manifest's directory. Only `..` segments followed
 * by `.lazybackup-chunks` are accepted; e.g. `../.lazybackup-chunks`.
 */
export function isSafeChunkStoreRelPath(store: string): boolean {
  return /^(?:\.\.\/)*\.lazybackup-chunks$/.test(store);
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

/** `ab/<64 hex>.gz` (unencrypted) or `ab/<64 hex>.gz.age` (encrypted). */
export function chunkFileName(id: string, encrypted: boolean): string {
  assertChunkId(id);
  return `${id.slice(0, 2)}/${id}.gz${encrypted ? '.age' : ''}`;
}

export function assertChunkId(id: string): string {
  if (typeof id !== 'string' || !HEX64_RE.test(id)) {
    throw new Error(`Invalid chunk id: ${JSON.stringify(id)}`);
  }
  return id;
}

/** Validate a relative chunk object name (`ab/<id>.gz[.age]`). */
export function assertSafeChunkFileName(name: string): string {
  const match = CHUNK_FILE_RE.exec(name);
  if (!match) {
    throw new Error(`Invalid chunk file name: ${JSON.stringify(name)}`);
  }
  const id = match[2]!;
  if (id.slice(0, 2) !== match[1]) {
    throw new Error(`Invalid chunk file name (wrong shard): ${JSON.stringify(name)}`);
  }
  return name;
}

export function isSafeChunkFileName(name: string): boolean {
  const match = CHUNK_FILE_RE.exec(name);
  return Boolean(match && match[2]!.slice(0, 2) === match[1]);
}

export function chunkIdFromFileName(name: string): string | null {
  const match = CHUNK_FILE_RE.exec(name);
  return match ? match[2]! : null;
}

/** `store` field for a manifest at `manifestRelPath` (relative to the base). */
export function chunkStoreRelPathForManifest(manifestRelPath: string): string {
  assertSafeManifestRelPath(manifestRelPath);
  const depth = manifestRelPath.split('/').length - 1;
  return `${'../'.repeat(depth)}${CHUNK_STORE_DIR}`;
}

/**
 * True when a manifest's `store` field resolves (from the manifest folder) to
 * this destination's chunk directory. GC uses it to ignore manifests that
 * point somewhere else.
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
  const resolved = path.posix.normalize(
    path.posix.join(path.posix.dirname(manifestRelPath), storeField)
  );
  return resolved === CHUNK_STORE_DIR;
}

const hex64Schema = z.string().regex(HEX64_RE, 'Expected a lowercase 64-character hex id');

const chunkerSchema = z.strictObject({
  algorithm: z.literal(CHUNKER_V1.algorithm),
  min: z.literal(CHUNKER_V1.min),
  avg: z.literal(CHUNKER_V1.avg),
  max: z.literal(CHUNKER_V1.max),
});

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
  store: z
    .string()
    .refine(isSafeChunkStoreRelPath, 'Unsafe chunk store path'),
  chunks: z.array(hex64Schema).min(1),
};

export const chunkManifestSchema = z
  .strictObject({
    ...baseManifestShape,
    rawSize: z.number().int().nonnegative().optional(),
    contentSha256: hex64Schema.optional(),
    sealed: z.string().min(1).optional(),
  })
  .superRefine((manifest, ctx) => {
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
  const result = chunkManifestSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid chunk manifest: ${issues}`);
  }
  return result.data;
}

export function serializeChunkManifest(manifest: ChunkManifest): Buffer {
  const parsed = chunkManifestSchema.parse(manifest);
  // No trailing newline: SSH manifest reads return exact bytes via the binary
  // stream path, and a stable serialization keeps the manifest sha verifiable.
  return Buffer.from(JSON.stringify(parsed, null, 2), 'utf8');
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
