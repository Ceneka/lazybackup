/**
 * List of the files a plain S3 tree run stored.
 *
 * A non-versioned prefix keeps the objects of files that were deleted at the
 * source: S3 mirrors never delete (`deleteExtraneous` does not apply to S3),
 * and deleting from a bucket that may hold other data is not worth the risk.
 * Instead every run writes this small object last, and restores, browsing,
 * restore tests and linked copies read exactly the files it names. Its SHA-256
 * is the run's `artifactSha256`, so a row without one (written by an older
 * version) keeps the "everything under the prefix" behaviour.
 */
import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import { gunzipSync, gzipSync } from 'zlib';
import { normalizeS3Prefix } from '@/lib/backup/destination';

/** Object name directly under the tree's prefix; never treated as a backed-up file. */
export const S3_TREE_MANIFEST_NAME = '.lazybackup-tree-v1';

const FORMAT = 'lazybackup-s3-tree';

export type S3TreeManifestFile = { path: string; size: number; mtimeMs: number };

export type S3TreeManifest = {
  /** `file`: the backup source was one file (the only entry), not a folder. */
  root: 'dir' | 'file';
  files: S3TreeManifestFile[];
};

export function s3TreeManifestKey(prefix: string): string {
  const base = normalizeS3Prefix(prefix);
  return base ? `${base}/${S3_TREE_MANIFEST_NAME}` : S3_TREE_MANIFEST_NAME;
}

/** Gzip NDJSON: header line, then one `[path, size, mtimeMs]` line per file. */
export function encodeS3TreeManifest(manifest: S3TreeManifest): { bytes: Buffer; sha256: string } {
  const lines = [
    JSON.stringify({
      format: FORMAT,
      version: 1,
      root: manifest.root,
      files: manifest.files.length,
    }),
  ];
  for (const file of manifest.files) {
    lines.push(JSON.stringify([file.path, file.size, Math.floor(file.mtimeMs)]));
  }
  const bytes = gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function decodeS3TreeManifest(bytes: Buffer): S3TreeManifest {
  const lines = gunzipSync(bytes).toString('utf8').split('\n');
  const header = JSON.parse(lines[0] || 'null') as Record<string, unknown> | null;
  if (header?.format !== FORMAT || header.version !== 1) {
    throw new Error('unknown format');
  }
  const files: S3TreeManifestFile[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    if (!lines[i]) continue;
    const row = JSON.parse(lines[i]!) as unknown;
    if (
      !Array.isArray(row) ||
      typeof row[0] !== 'string' ||
      !row[0] ||
      typeof row[1] !== 'number' ||
      typeof row[2] !== 'number'
    ) {
      throw new Error('invalid entry');
    }
    files.push({ path: row[0], size: row[1], mtimeMs: row[2] });
  }
  if (files.length !== header.files) throw new Error('truncated list');
  return { root: header.root === 'file' ? 'file' : 'dir', files };
}

export type LoadedS3TreeManifest = {
  /** Null: use everything stored under the prefix. */
  manifest: S3TreeManifest | null;
  /** Why the recorded list could not be used as expected. */
  warning: string | null;
};

const CACHE_MAX = 3;
const CACHE_MAX_FILES = 200_000;
/** Keyed by content hash, so an entry can never be stale. */
const cache = new Map<string, S3TreeManifest>();

export function isS3NotFound(error: unknown): boolean {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return (
    value?.$metadata?.httpStatusCode === 404 ||
    value?.name === 'NoSuchKey' ||
    value?.name === 'NotFound'
  );
}

/**
 * Load the file list of a run. `expectedSha256` is the run's `artifactSha256`;
 * null means the run recorded none. A missing or damaged list never blocks
 * access to the files: it falls back to the whole prefix with a warning.
 */
export async function loadS3TreeManifest(
  client: S3Client,
  bucket: string,
  prefix: string,
  expectedSha256: string | null | undefined,
  signal?: AbortSignal
): Promise<LoadedS3TreeManifest> {
  if (!expectedSha256) return { manifest: null, warning: null };
  const cached = cache.get(expectedSha256);
  if (cached) return { manifest: cached, warning: null };

  const everything = 'using every object stored under the prefix, which can include files deleted at the source before this run';
  let bytes: Buffer;
  try {
    const response = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: s3TreeManifestKey(prefix) }),
      { abortSignal: signal }
    );
    bytes = Buffer.from(await response.Body!.transformToByteArray());
  } catch (error) {
    if (signal?.aborted || !isS3NotFound(error)) throw error;
    return {
      manifest: null,
      warning: `The file list of this run (${S3_TREE_MANIFEST_NAME}) is missing from the bucket; ${everything}`,
    };
  }
  let manifest: S3TreeManifest;
  try {
    manifest = decodeS3TreeManifest(bytes);
  } catch (error) {
    return {
      manifest: null,
      warning: `The file list of this run (${S3_TREE_MANIFEST_NAME}) is damaged (${error instanceof Error ? error.message : String(error)}); ${everything}`,
    };
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expectedSha256) {
    return {
      manifest,
      warning:
        'The bucket holds the file list of a later run than this one; using that list, which describes what is stored now',
    };
  }
  if (manifest.files.length <= CACHE_MAX_FILES) {
    cache.set(sha256, manifest);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return { manifest, warning: null };
}
