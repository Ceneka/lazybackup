import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createWriteStream, type Dirent } from 'fs';
import fs from 'fs/promises';
import http from 'http';
import https from 'https';
import path from 'path';
import { PassThrough, Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import { createThrottledReadStream, createThrottleTransform } from '@/lib/net/throttle';
import {
  planFileRetentionWithSource,
  isBackupArtifactFileName,
  type FileCleanupResult,
  type RetentionAgeUnit,
  type SourceNamesLister,
} from '@/lib/backup/file-retention';
import { confineS3KeyPath } from '@/lib/backup/local-paths';
import { createExcludeMatcher } from '@/lib/backup/exclude-patterns';
import {
  assertS3EndpointAllowed,
  type S3EndpointPolicy,
} from '@/lib/s3/endpoint';
import { formatS3ConnectionError, normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { createPinnedLookup } from '@/lib/net/pinned-fetch';
import { parseVersionDirName } from '@/lib/backup/version-names';
import {
  createS3ClientCache,
  type S3ClientCache,
  type S3ClientLease,
} from '@/lib/s3/client-cache';
import {
  encodeS3TreeManifest,
  isS3NotFound,
  loadS3TreeManifest,
  S3_TREE_MANIFEST_NAME,
  s3TreeManifestKey,
  type S3TreeManifestFile,
} from '@/lib/s3/tree-manifest';

export type S3ProfileConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean | null;
  allowPrivateEndpoint?: boolean | null;
};

function endpointPolicy(profile: S3ProfileConfig): S3EndpointPolicy {
  return { allowPrivate: profile.allowPrivateEndpoint };
}

export async function createS3Client(profile: S3ProfileConfig): Promise<S3Client> {
  const normalized = normalizeS3ProfileFields(profile);
  const addresses = await assertS3EndpointAllowed(
    normalized.endpoint,
    endpointPolicy(profile)
  );
  const lookup = createPinnedLookup(addresses);
  return new S3Client({
    endpoint: normalized.endpoint,
    region: normalized.region || 'us-east-1',
    credentials: {
      accessKeyId: normalized.accessKeyId,
      secretAccessKey: normalized.secretAccessKey ?? profile.secretAccessKey,
    },
    forcePathStyle: profile.forcePathStyle !== false,
    followRegionRedirects: false,
    requestHandler: new NodeHttpHandler({
      httpAgent: new http.Agent({ lookup }),
      httpsAgent: new https.Agent({ lookup }),
    }),
  });
}

type GlobalWithS3ClientCache = typeof globalThis & {
  __lazybackupS3ClientCache?: S3ClientCache;
};

// Route handlers and instrumentation can load separate module copies; share
// the client cache via globalThis (same pattern as storage-stats).
function s3ClientCache(): S3ClientCache {
  const g = globalThis as GlobalWithS3ClientCache;
  g.__lazybackupS3ClientCache ??= createS3ClientCache({ createClient: createS3Client });
  return g.__lazybackupS3ClientCache;
}

/** Lease the cached client for the profile; caller must `release()` when done. */
export async function acquireS3Client(profile: S3ProfileConfig): Promise<S3ClientLease> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return s3ClientCache().acquire(normalizedProfile);
}

/** Run `fn` with a cached client for the profile's normalized connection fields. */
export async function withS3Client<T>(
  profile: S3ProfileConfig,
  fn: (client: S3Client) => Promise<T> | T
): Promise<T> {
  return s3ClientCache().withClient(profile, fn);
}

/** Drop cached clients (tests); active uses keep their client until release. */
export async function clearS3ClientCache(): Promise<void> {
  await s3ClientCache().clear();
}

/** Retire the cached client for a stored profile after it is updated or deleted. */
export async function invalidateS3ClientProfile(profile: S3ProfileConfig): Promise<void> {
  await s3ClientCache().invalidate(profile);
}

export function joinS3Key(...parts: string[]): string {
  return parts
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

export async function testS3Connection(profile: S3ProfileConfig): Promise<void> {
  const normalized = normalizeS3ProfileFields(profile);
  const client = await createS3Client(normalized);
  try {
    await client.send(new HeadBucketCommand({ Bucket: normalized.bucket }));
  } catch (error) {
    // Some providers reject HeadBucket; fall back to a cheap list.
    try {
      await client.send(
        new ListObjectsV2Command({
          Bucket: normalized.bucket,
          MaxKeys: 1,
        })
      );
    } catch (listError) {
      throw new Error(formatS3ConnectionError(listError ?? error));
    }
  } finally {
    client.destroy();
  }
}

export type S3ObjectInfo = {
  key: string;
  size: number;
  lastModifiedMs: number;
  /** ETag as listed (quoted, as the provider returned it); empty when absent. */
  etag?: string;
};

/** Minimal client surface used by the listing helper (tests pass a fake). */
export type S3SendClient = {
  send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any>;
};


export function nextS3ContinuationToken(
  result: { IsTruncated?: boolean; NextContinuationToken?: string },
  seenTokens: Set<string>,
  label: string
): string | undefined {
  if (!result.IsTruncated) return undefined;
  const token = result.NextContinuationToken;
  if (!token) {
    throw new Error(`S3 listing of ${label} was truncated without a continuation token`);
  }
  if (seenTokens.has(token)) {
    throw new Error(`S3 listing of ${label} repeated a continuation token`);
  }
  seenTokens.add(token);
  return token;
}

/**
 * List every object under `prefix/` (folder markers ending in `/` skipped).
 * Shared by `downloadPrefix` and the incremental S3 path source so both see
 * the same tree.
 */
export async function listObjectsUnderPrefixWithClient(
  client: S3SendClient,
  bucket: string,
  prefix: string,
  options?: { signal?: AbortSignal }
): Promise<S3ObjectInfo[]> {
  const normalized = normalizeS3Prefix(prefix);
  const listPrefix = normalized ? `${normalized}/` : '';
  const objects: S3ObjectInfo[] = [];

  let continuationToken: string | undefined;
  const seenTokens = new Set<string>();
  do {
    options?.signal?.throwIfAborted();
    const result = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: listPrefix,
        ContinuationToken: continuationToken,
      }),
      options?.signal ? { abortSignal: options.signal } : undefined
    );
    for (const obj of result.Contents || []) {
      if (!obj.Key || obj.Key.endsWith('/')) continue;
      objects.push({
        key: obj.Key,
        size: obj.Size ?? 0,
        lastModifiedMs: obj.LastModified?.getTime() ?? 0,
        etag: obj.ETag ?? '',
      });
    }
    continuationToken = nextS3ContinuationToken(
      result,
      seenTokens,
      listPrefix || '/'
    );
  } while (continuationToken);

  return objects;
}

export async function listObjectsUnderPrefix(
  profile: S3ProfileConfig,
  prefix: string
): Promise<S3ObjectInfo[]> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    listObjectsUnderPrefixWithClient(client, normalizedProfile.bucket, prefix)
  );
}

/** Test seam: list version prefixes using an already-created client. */
export async function listVersionPrefixesWithClient(
  client: S3Client,
  bucket: string,
  basePrefix: string
): Promise<Array<{ name: string; prefix: string; lastModifiedMs: number }>> {
  const normalized = normalizeS3Prefix(basePrefix);
  const listPrefix = normalized ? `${normalized}/` : '';
  const versions: Array<{ name: string; prefix: string; lastModifiedMs: number }> = [];

  let continuationToken: string | undefined;
  const seenTokens = new Set<string>();
  do {
    const result = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: listPrefix,
        Delimiter: '/',
        ContinuationToken: continuationToken,
      })
    );
    for (const cp of result.CommonPrefixes || []) {
      if (!cp.Prefix) continue;
      const name = cp.Prefix.slice(listPrefix.length).replace(/\/+$/, '');
      // Hidden prefixes (the `.lazybackup-chunks` store) are not version
      // folders: skip them before any per-version enrichment listing.
      if (!name || name.startsWith('.')) continue;
      versions.push({
        name,
        prefix: normalizeS3Prefix(cp.Prefix),
        // Version retention only reads `time` for names that do not parse as
        // version folders (valid names derive their calendar from the name).
        lastModifiedMs: 0,
      });
    }
    continuationToken = nextS3ContinuationToken(
      result,
      seenTokens,
      listPrefix || '/'
    );
  } while (continuationToken);

  const unparsed = versions.filter((version) => parseVersionDirName(version.name) === null);
  let cursor = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    for (;;) {
      if (failures.length > 0) return;
      const index = cursor;
      cursor += 1;
      const version = unparsed[index];
      if (!version) return;
      try {
        const objects = await listObjectsUnderPrefixWithClient(
          client,
          bucket,
          version.prefix
        );
        version.lastModifiedMs = objects.reduce(
          (max, o) => Math.max(max, o.lastModifiedMs),
          0
        );
      } catch (error) {
        failures.push(error);
        return;
      }
    }
  };
  if (unparsed.length > 0) {
    const workerCount = Math.min(4, unparsed.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (failures.length > 0) throw failures[0];
  }

  return versions.sort((a, b) => a.name.localeCompare(b.name));
}

/** List immediate child "directories" (common prefixes) under a prefix. */
export async function listVersionPrefixes(
  profile: S3ProfileConfig,
  basePrefix: string
): Promise<Array<{ name: string; prefix: string; lastModifiedMs: number }>> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    listVersionPrefixesWithClient(client, normalizedProfile.bucket, basePrefix)
  );
}

export type S3DeleteResult = {
  /** Keys the provider confirmed as deleted. */
  deletedKeys: string[];
  /** `key: code` per object that was refused, or the request error. */
  errors: string[];
};

/**
 * Delete keys in batches. A 200 response can still carry per-key errors (for
 * example credentials without `s3:DeleteObject`), so they are returned.
 */
export async function deleteKeysWithClient(
  client: S3SendClient,
  bucket: string,
  keys: string[]
): Promise<S3DeleteResult> {
  const deletedKeys: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    let result: { Errors?: Array<{ Key?: string; Code?: string; Message?: string }> };
    try {
      result = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: chunk.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      break;
    }
    const refused = result.Errors ?? [];
    for (const entry of refused) {
      errors.push(
        `${entry.Key ?? 'unknown key'}: ${entry.Code ?? entry.Message ?? 'delete refused'}`
      );
    }
    // An error without a key could be about any object of the batch.
    if (refused.some((entry) => !entry.Key)) continue;
    const refusedKeys = new Set(refused.map((entry) => entry.Key));
    deletedKeys.push(...chunk.filter((key) => !refusedKeys.has(key)));
  }
  return { deletedKeys, errors };
}

/** One line for a failed delete: how many objects, and the first reason. */
export function describeS3DeleteErrors(errors: readonly string[]): string {
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
  return `S3 refused to delete ${errors[0]}${more}`;
}

export async function deleteObjectsByKeys(
  profile: S3ProfileConfig,
  keys: string[]
): Promise<S3DeleteResult> {
  if (keys.length === 0) return { deletedKeys: [], errors: [] };
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    deleteKeysWithClient(client, normalizedProfile.bucket, keys)
  );
}

export type S3PrefixDeleteResult = {
  /** `none`: every object is still there; `partial`: some are gone. */
  state: 'deleted' | 'partial' | 'none';
  deleted: number;
  errors: string[];
};

/** Delete everything under a prefix and report what is really left. */
export async function deletePrefixWithClient(
  client: S3SendClient,
  bucket: string,
  prefix: string
): Promise<S3PrefixDeleteResult> {
  const before = await listObjectsUnderPrefixWithClient(client, bucket, prefix);
  const { deletedKeys, errors } = await deleteKeysWithClient(
    client,
    bucket,
    before.map((object) => object.key)
  );
  if (errors.length === 0) {
    return { state: 'deleted', deleted: deletedKeys.length, errors };
  }
  // The answer may have been lost after the provider acted: look again.
  const left = await listObjectsUnderPrefixWithClient(client, bucket, prefix)
    .then((objects) => objects.length)
    .catch(() => before.length - deletedKeys.length);
  return {
    state: left === 0 ? 'deleted' : left < before.length ? 'partial' : 'none',
    deleted: before.length - left,
    errors,
  };
}

export async function deletePrefixDetailed(
  profile: S3ProfileConfig,
  prefix: string
): Promise<S3PrefixDeleteResult> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    deletePrefixWithClient(client, normalizedProfile.bucket, prefix)
  );
}

/** Delete everything under a prefix; throws when any object is still there. */
export async function deletePrefix(
  profile: S3ProfileConfig,
  prefix: string
): Promise<number> {
  const result = await deletePrefixDetailed(profile, prefix);
  if (result.state !== 'deleted') throw new Error(describeS3DeleteErrors(result.errors));
  return result.deleted;
}

/** Base64 form of a SHA-256 hex digest, as S3's `ChecksumSHA256` expects. */
export function sha256HexToBase64(hex: string): string {
  const normalized = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error('Invalid SHA-256 hex digest');
  }
  return Buffer.from(normalized, 'hex').toString('base64');
}

/**
 * True when an upload error means the S3-compatible provider does not accept
 * (or implement) the checksum headers we sent, not that the bytes were bad.
 * Digest mismatches must keep failing the run.
 */
export function isChecksumUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as {
    name?: unknown;
    Code?: unknown;
    message?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const name =
    typeof value.name === 'string'
      ? value.name
      : typeof value.Code === 'string'
        ? value.Code
        : '';
  const message = typeof value.message === 'string' ? value.message : '';
  const text = `${name} ${message}`.trim();
  if (!text) return false;

  // A checksum that was accepted but does not match the body is corruption
  // (or a broken provider): retrying without integrity would hide it.
  if (/mismatch|does not match|did not match|bad ?digest|invalid ?digest/i.test(text)) {
    return false;
  }

  const mentionsChecksum = /checksum|x-amz-checksum|x-amz-sdk-checksum/i.test(text);
  const mentionsHeader = /\bheader\b/i.test(text);
  if (value.$metadata?.httpStatusCode === 501) {
    return mentionsChecksum || mentionsHeader;
  }
  if (!mentionsChecksum && !mentionsHeader) return false;
  return /not\s+implement|unsupported|not\s+supported|invalid|unexpected|unknown|not\s+allowed|unrecognized|malformed|doesn'?t support|does not support/i.test(
    text
  );
}

/** S3 allows 10 000 parts; the margin covers a size that is only an estimate. */
const S3_MAX_PLANNED_PARTS = 9_000;
const S3_MIN_PART_BYTES = 5 * 1024 * 1024;

/**
 * Multipart part size for a body of `size` bytes. The SDK cannot size a stream
 * itself (a throttled upload) and would stop at 10 000 × 5 MiB ≈ 52 GB.
 */
export function s3PartSizeFor(size: number, minimum = S3_MIN_PART_BYTES): number {
  return Math.max(minimum, Math.ceil(size / S3_MAX_PLANNED_PARTS));
}

/** Size of a stored object; null when it is missing or may not be read. */
export async function headObjectSize(
  profile: S3ProfileConfig,
  key: string,
  options?: { signal?: AbortSignal }
): Promise<number | null> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, async (client) => {
    try {
      const head = await client.send(
        new HeadObjectCommand({ Bucket: normalizedProfile.bucket, Key: key }),
        { abortSignal: options?.signal }
      );
      return head.ContentLength ?? null;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      if (isS3NotFound(error) || status === 403) return null;
      throw error;
    }
  });
}

export type S3UploadVerification =
  /** Object checksum (and size) matched. */
  | 'checksum'
  /** Provider ignored/rejected checksums; only the landed size was verified. */
  | 'size'
  /** Provider did not report a size on HEAD either. */
  | 'none';

export type S3UploadOptions = {
  /** Expected SHA-256 (hex) of the bytes being uploaded. */
  sha256Hex?: string | null;
  /** HEAD the object after upload (default true). */
  verifyLanded?: boolean;
  bandwidthLimitKbps?: number | null;
  /** Abort the upload (run cancelled). */
  signal?: AbortSignal;
};

export async function uploadFile(
  profile: S3ProfileConfig,
  localFilePath: string,
  key: string,
  options?: S3UploadOptions
): Promise<{ key: string; size: number; verification: S3UploadVerification }> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    uploadFileWithClient(client, normalizedProfile, localFilePath, key, options)
  );
}

async function uploadFileWithClient(
  client: S3Client,
  profile: S3ProfileConfig,
  localFilePath: string,
  key: string,
  options?: S3UploadOptions
): Promise<{ key: string; size: number; verification: S3UploadVerification }> {
  const stat = await fs.stat(localFilePath);
  const expectedSha256 = options?.sha256Hex?.trim().toLowerCase() || null;
  const multipart = stat.size > 5 * 1024 * 1024;
  let checksumsRejected = false;
  const signal = options?.signal;

  const push = async (withChecksum: boolean) => {
    signal?.throwIfAborted();
    const body = createThrottledReadStream(
      localFilePath,
      options?.bandwidthLimitKbps != null
        ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
        : null
    );
    try {
      if (multipart) {
        const upload = new Upload({
          client,
          params: {
            Bucket: profile.bucket,
            Key: key,
            Body: body,
            ...(withChecksum ? { ChecksumAlgorithm: 'SHA256' as const } : {}),
          },
          partSize: s3PartSizeFor(stat.size),
        });
        const abortUpload = () => {
          void upload.abort().catch(() => {});
        };
        if (signal?.aborted) abortUpload();
        signal?.addEventListener('abort', abortUpload, { once: true });
        try {
          await upload.done();
        } finally {
          signal?.removeEventListener('abort', abortUpload);
        }
      } else {
        await client.send(
          new PutObjectCommand({
            Bucket: profile.bucket,
            Key: key,
            Body: body,
            ContentLength: stat.size,
            ...(withChecksum && expectedSha256
              ? { ChecksumSHA256: sha256HexToBase64(expectedSha256) }
              : {}),
          }),
          { abortSignal: signal }
        );
      }
    } catch (error) {
      body.destroy();
      throw error;
    }
  };

  const wantChecksum = Boolean(expectedSha256);
  if (wantChecksum) {
    try {
      await push(true);
    } catch (error) {
      if (signal?.aborted || !isChecksumUnsupportedError(error)) throw error;
      // Older MinIO / B2 / Garage reject x-amz-checksum-*; the object was not
      // stored, so retry once without integrity headers.
      checksumsRejected = true;
      await push(false);
    }
  } else {
    await push(false);
  }

  let verification: S3UploadVerification = wantChecksum && !checksumsRejected ? 'checksum' : 'size';
  if (options?.verifyLanded !== false) {
    let head: { ContentLength?: number; ChecksumSHA256?: string } = {};
    try {
      head = await client.send(
        new HeadObjectCommand({ Bucket: profile.bucket, Key: key }),
        { abortSignal: signal }
      );
    } catch (error) {
      // Write-only credentials (e.g. a B2/R2 key without read) cannot HEAD
      // what they just wrote. The upload itself succeeded, so keep the run
      // and report what was actually verified instead of failing it.
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      if (status !== 403) throw error;
    }
    if (typeof head.ContentLength === 'number') {
      if (head.ContentLength !== stat.size) {
        throw new Error(
          `S3 upload verification failed for s3://${profile.bucket}/${key}: ` +
            `expected ${stat.size} bytes, the object has ${head.ContentLength}`
        );
      }
    } else if (verification !== 'checksum') {
      verification = 'none';
    }
    // A single PutObject can echo the full-object digest; multipart HEAD
    // returns a composite digest, so only compare the simple upload.
    if (
      verification === 'checksum' &&
      !multipart &&
      expectedSha256 &&
      typeof head.ChecksumSHA256 === 'string'
    ) {
      if (head.ChecksumSHA256 !== sha256HexToBase64(expectedSha256)) {
        throw new Error(
          `S3 upload verification failed for s3://${profile.bucket}/${key}: ` +
            'stored SHA-256 checksum does not match the archive'
        );
      }
    }
  }
  return { key, size: stat.size, verification };
}

export type S3UploadDirectoryResult = {
  fileCount: number;
  totalSize: number;
  /**
   * Symlinks (relative to the uploaded root) that were not uploaded because S3
   * objects cannot represent them. Callers surface this in the backup log.
   */
  skippedSymlinks: string[];
  /** Vanished or changing files and objects left by earlier runs, for the log. */
  warnings: string[];
  /** SHA-256 of the stored file list (`writeManifest`), recorded on the run. */
  manifestSha256?: string;
};

export type S3UnstorableFile = { path: string; reason: string };

/** Longest object key S3 accepts, in UTF-8 bytes. */
const S3_MAX_KEY_BYTES = 1024;
const S3_LISTED_FILES_MAX = 20;

function formatCappedList(items: string[]): string[] {
  const shown = items.slice(0, S3_LISTED_FILES_MAX).map((item) => `- ${item}`);
  if (items.length > shown.length) shown.push(`- … and ${items.length - shown.length} more`);
  return shown;
}

/**
 * Collect regular files under `rootDir` for an S3 upload. Symlinks are not
 * followed: they are reported instead of silently disappearing from the
 * backup (an S3 path backup cannot preserve them). `excludePatterns` uses the
 * same rsync-style syntax as path transfers; excluded directories are not
 * descended into. A root that is a single file yields that file. Names S3
 * cannot hold and unreadable folders are returned as `unstorable`.
 */
export async function listLocalFilesForS3Upload(
  rootDir: string,
  options?: { excludePatterns?: string[] }
): Promise<{
  files: string[];
  skippedSymlinks: string[];
  root: 'dir' | 'file';
  unstorable: S3UnstorableFile[];
}> {
  const results: string[] = [];
  const skippedSymlinks: string[] = [];
  const unstorable: S3UnstorableFile[] = [];
  if ((await fs.stat(rootDir)).isFile()) {
    return { files: [rootDir], skippedSymlinks, root: 'file', unstorable };
  }
  const isExcluded = createExcludeMatcher(options?.excludePatterns ?? []);
  async function walk(current: string) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (current === rootDir) throw error;
      if (code === 'ENOENT') return;
      if (code !== 'EACCES' && code !== 'EPERM') throw error;
      unstorable.push({
        path: path.relative(rootDir, current),
        reason: 'folder cannot be read (permission denied)',
      });
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      const isDirectory = entry.isDirectory();
      if (isExcluded(rel, isDirectory)) continue;
      // Undecodable names arrive with U+FFFD in place of the original bytes,
      // so opening them would look like a file that vanished.
      if (entry.name.includes('\uFFFD') && !(await fs.lstat(full).catch(() => null))) {
        unstorable.push({ path: rel, reason: 'name is not valid UTF-8' });
      } else if (entry.isSymbolicLink()) {
        skippedSymlinks.push(rel);
      } else if (isDirectory) {
        await walk(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  await walk(rootDir);
  return { files: results, skippedSymlinks, root: 'dir', unstorable };
}

/**
 * Upload one file of a tree. The size is taken from the open file and exactly
 * that many bytes are sent, so a log that grows or shrinks meanwhile cannot
 * break the request.
 */
async function uploadTreeFile(
  client: S3Client,
  profile: S3ProfileConfig,
  localFilePath: string,
  key: string,
  options: { bandwidthLimitKbps?: number | null; signal?: AbortSignal }
): Promise<{ size: number; mtimeMs: number; changed: boolean }> {
  const handle = await fs.open(localFilePath, 'r');
  try {
    const before = await handle.stat();
    const rate =
      options.bandwidthLimitKbps != null
        ? bandwidthLimitBytesPerSecond(options.bandwidthLimitKbps)
        : null;
    let size = 0;
    if (before.size > S3_MIN_PART_BYTES) {
      const body = createThrottledReadStream(localFilePath, rate, before.size);
      const counted = body.pipe(
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length;
            callback(null, chunk);
          },
        })
      );
      body.on('error', (error) => counted.destroy(error));
      const upload = new Upload({
        client,
        params: { Bucket: profile.bucket, Key: key, Body: counted },
        partSize: s3PartSizeFor(before.size),
      });
      const abortUpload = () => {
        void upload.abort().catch(() => {});
      };
      if (options.signal?.aborted) abortUpload();
      options.signal?.addEventListener('abort', abortUpload, { once: true });
      try {
        await upload.done();
      } catch (error) {
        body.destroy();
        throw error;
      } finally {
        options.signal?.removeEventListener('abort', abortUpload);
      }
    } else {
      const buffer = Buffer.alloc(before.size);
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (bytesRead === 0) break;
        size += bytesRead;
      }
      const content = buffer.subarray(0, size);
      await client.send(
        new PutObjectCommand({
          Bucket: profile.bucket,
          Key: key,
          Body: rate && size > 0 ? throttledBody(content, rate) : content,
          ContentLength: size,
        }),
        { abortSignal: options.signal }
      );
    }
    const after = await handle.stat();
    return {
      size,
      mtimeMs: before.mtimeMs,
      changed:
        size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

function throttledBody(content: Buffer, bytesPerSecond: number): Readable {
  const output = new PassThrough();
  pipeline(Readable.from([content]), createThrottleTransform(bytesPerSecond), output).catch(
    (error) => output.destroy(error instanceof Error ? error : new Error(String(error)))
  );
  return output;
}

/** Why this one file can never be stored, or null when the error concerns the whole run. */
function unstorableReason(error: unknown): string | null {
  const value = error as { code?: string; name?: string; syscall?: string };
  if (value?.syscall && (value.code === 'EACCES' || value.code === 'EPERM')) {
    return 'cannot be read (permission denied)';
  }
  if (value?.syscall && value.code === 'EIO') return 'read error on the source disk (EIO)';
  if (value?.name === 'KeyTooLongError' || value?.name === 'XMinioInvalidObjectName') {
    return `name refused by the S3 provider (${value.name})`;
  }
  return null;
}

/** Everything else was uploaded; the run still fails so the gap is noticed. */
export class S3UnstorableFilesError extends Error {
  constructor(
    readonly files: S3UnstorableFile[],
    uploadedFiles: number
  ) {
    super(
      [
        `${files.length} file(s) or folder(s) could not be stored on S3 (${uploadedFiles} other file(s) were uploaded):`,
        ...formatCappedList(files.map((file) => `${JSON.stringify(file.path)}: ${file.reason}`)),
        'Fix the permissions, rename them or add them to the exclude patterns. Names that are not valid UTF-8 can be backed up with "Deduplicate storage" enabled.',
      ].join('\n')
    );
    this.name = 'S3UnstorableFilesError';
  }
}

export async function uploadDirectory(
  profile: S3ProfileConfig,
  localDir: string,
  prefix: string,
  options?: {
    bandwidthLimitKbps?: number | null;
    signal?: AbortSignal;
    excludePatterns?: string[];
    /** Backups only: store the list of this run's files (see tree-manifest.ts). */
    writeManifest?: boolean;
  }
): Promise<S3UploadDirectoryResult> {
  const { files, skippedSymlinks, root, unstorable } = await listLocalFilesForS3Upload(localDir, {
    excludePatterns: options?.excludePatterns,
  });
  const basePrefix = normalizeS3Prefix(prefix);
  const normalizedProfile = normalizeS3ProfileFields(profile);
  const signal = options?.signal;
  return withS3Client(normalizedProfile, async (client) => {
    let totalSize = 0;
    const stored: S3TreeManifestFile[] = [];
    const vanished: string[] = [];
    const changed: string[] = [];
    for (const file of files) {
      signal?.throwIfAborted();
      const rel =
        root === 'file'
          ? path.basename(file)
          : path.relative(localDir, file).split(path.sep).join('/');
      // The list of a previous backup that is itself being backed up.
      if (options?.writeManifest && rel === S3_TREE_MANIFEST_NAME) continue;
      const key = basePrefix ? `${basePrefix}/${rel}` : rel;
      if (Buffer.byteLength(key, 'utf8') > S3_MAX_KEY_BYTES) {
        unstorable.push({ path: rel, reason: `object key is longer than ${S3_MAX_KEY_BYTES} bytes` });
        continue;
      }
      // Plain path trees are not archive landings: skipping the per-file HEAD
      // keeps a 10 000-file upload from issuing 10 000 extra requests.
      try {
        const result = await uploadTreeFile(client, normalizedProfile, file, key, {
          bandwidthLimitKbps: options?.bandwidthLimitKbps,
          signal,
        });
        totalSize += result.size;
        stored.push({ path: rel, size: result.size, mtimeMs: result.mtimeMs });
        if (result.changed) changed.push(rel);
      } catch (error) {
        if (signal?.aborted) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (root === 'dir' && (code === 'ENOENT' || code === 'ENOTDIR')) {
          vanished.push(rel);
          continue;
        }
        const reason = unstorableReason(error);
        if (!reason) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`Upload of ${JSON.stringify(rel)} to S3 failed: ${message}`, {
            cause: error,
          });
        }
        unstorable.push({ path: rel, reason });
      }
    }
    if (unstorable.length > 0) throw new S3UnstorableFilesError(unstorable, stored.length);
    if (vanished.length > 0 && stored.length === 0) {
      throw new Error('Every file disappeared from the source while it was being uploaded');
    }

    const warnings: string[] = [];
    if (vanished.length > 0) {
      warnings.push(
        `WARNING: ${vanished.length} file(s) disappeared from the source during the backup and were skipped:`,
        ...formatCappedList(vanished)
      );
    }
    if (changed.length > 0) {
      warnings.push(
        `WARNING: ${changed.length} file(s) changed while being uploaded; the copy may mix old and new content:`,
        ...formatCappedList(changed)
      );
    }
    let manifestSha256: string | undefined;
    if (options?.writeManifest) {
      signal?.throwIfAborted();
      const encoded = encodeS3TreeManifest({ root, files: stored });
      await client.send(
        new PutObjectCommand({
          Bucket: normalizedProfile.bucket,
          Key: s3TreeManifestKey(basePrefix),
          Body: encoded.bytes,
          ContentLength: encoded.bytes.length,
        }),
        { abortSignal: signal }
      );
      manifestSha256 = encoded.sha256;
      const note = await otherObjectsNote(client, normalizedProfile.bucket, basePrefix, stored, signal);
      if (note) warnings.push(note);
    }
    return { fileCount: stored.length, totalSize, skippedSymlinks, warnings, manifestSha256 };
  });
}

/** Informational; credentials without list permission must not fail the run. */
async function otherObjectsNote(
  client: S3Client,
  bucket: string,
  prefix: string,
  stored: S3TreeManifestFile[],
  signal?: AbortSignal
): Promise<string> {
  try {
    const base = prefix ? `${prefix}/` : '';
    const mine = new Set(stored.map((file) => base + file.path));
    mine.add(s3TreeManifestKey(prefix));
    const objects = await listObjectsUnderPrefixWithClient(client, bucket, prefix, { signal });
    const others = objects.filter((object) => !mine.has(object.key)).length;
    if (others === 0) return '';
    return `Note: ${others} other object(s) under this prefix are not part of this run (deleted at the source since, or stored by something else). They were left in place and are not restored.`;
  } catch {
    signal?.throwIfAborted();
    return '';
  }
}

export async function downloadFile(
  profile: S3ProfileConfig,
  key: string,
  localFilePath: string,
  options?: { signal?: AbortSignal }
): Promise<{ size: number }> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, (client) =>
    downloadFileWithClient(client, normalizedProfile, key, localFilePath, options)
  );
}

async function downloadFileWithClient(
  client: S3Client,
  profile: S3ProfileConfig,
  key: string,
  localFilePath: string,
  options?: { signal?: AbortSignal }
): Promise<{ size: number }> {
  await fs.mkdir(path.dirname(localFilePath), { recursive: true });
  const result = await client.send(
    new GetObjectCommand({
      Bucket: profile.bucket,
      Key: key,
    }),
    { abortSignal: options?.signal }
  );
  if (!result.Body) {
    throw new Error(`Empty body for s3://${profile.bucket}/${key}`);
  }
  // Downloaded artifacts can contain database dumps or private files: never
  // let the process umask decide their mode.
  const writeStream = createWriteStream(localFilePath, { mode: 0o600 });
  // Body is a Readable in Node
  if (options?.signal) {
    await pipeline(result.Body as NodeJS.ReadableStream, writeStream, {
      signal: options.signal,
    });
  } else {
    await pipeline(result.Body as NodeJS.ReadableStream, writeStream);
  }
  await fs.chmod(localFilePath, 0o600).catch(() => undefined);
  const stat = await fs.stat(localFilePath);
  return { size: stat.size };
}

export function confinedS3DownloadPath(
  localDir: string,
  objectKey: string,
  prefix: string
): string | null {
  const base = normalizeS3Prefix(prefix);
  const rel = base ? objectKey.slice(base.length).replace(/^\//, '') : objectKey;
  if (!rel) return null;
  return confineS3KeyPath(localDir, rel);
}

/** Mode of staged files that carry no permissions of their own (S3 objects). */
const S3_RESTORED_FILE_MODE = 0o644;
const S3_RESTORED_DIR_MODE = 0o755;

export type S3DownloadPrefixResult = {
  fileCount: number;
  totalSize: number;
  /** `localDir`, or the downloaded file when the backup source was one file. */
  treePath: string;
  /** Problems the caller has to show (only with `tree`). */
  warnings: string[];
};

/**
 * Download a prefix. With `tree` the prefix is a LazyBackup tree and only the
 * files of that run are fetched; without it (a user's own S3 source) everything
 * under the prefix is.
 */
export async function downloadPrefix(
  profile: S3ProfileConfig,
  prefix: string,
  localDir: string,
  options?: {
    signal?: AbortSignal;
    tree?: {
      /** The run's `artifactSha256` (null for runs of older versions). */
      manifestSha256: string | null | undefined;
      /** Report files missing from the bucket instead of failing (restores). */
      allowMissing?: boolean;
    };
    /** Use 0644/0755 instead of private modes (staging for a restore). */
    restoreModes?: boolean;
  }
): Promise<S3DownloadPrefixResult> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  const bucket = normalizedProfile.bucket;
  const signal = options?.signal;
  return withS3Client(normalizedProfile, async (client) => {
    const base = normalizeS3Prefix(prefix);
    const warnings: string[] = [];
    let keys: string[] | null = null;
    let singleFile = false;
    if (options?.tree) {
      const loaded = await loadS3TreeManifest(
        client,
        bucket,
        base,
        options.tree.manifestSha256,
        signal
      );
      if (loaded.warning) warnings.push(`WARNING: ${loaded.warning}`);
      if (loaded.manifest) {
        singleFile = loaded.manifest.root === 'file';
        keys = loaded.manifest.files.map((file) => (base ? `${base}/${file.path}` : file.path));
      }
    }
    const fromManifest = keys !== null;
    if (!keys) {
      const objects = await listObjectsUnderPrefixWithClient(client, bucket, prefix, { signal });
      const manifestKey = options?.tree ? s3TreeManifestKey(base) : null;
      keys = objects.map((object) => object.key).filter((key) => key !== manifestKey);
      if (keys.length === 0) {
        throw new Error(`No objects found under s3://${bucket}/${base}`);
      }
    }
    await fs.mkdir(localDir, { recursive: true });
    if (options?.restoreModes) await fs.chmod(localDir, S3_RESTORED_DIR_MODE);
    let totalSize = 0;
    let fileCount = 0;
    let treePath = localDir;
    const missing: string[] = [];
    const readyDirs = new Set<string>([path.resolve(localDir)]);
    for (const key of keys) {
      signal?.throwIfAborted();
      let localPath: string | null;
      try {
        localPath = confinedS3DownloadPath(localDir, key, prefix);
      } catch (error) {
        throw new Error(
          `Unsafe S3 object key ${JSON.stringify(key)}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (!localPath) continue;
      try {
        const downloaded = await downloadFileWithClient(
          client,
          normalizedProfile,
          key,
          localPath,
          { signal }
        );
        totalSize += downloaded.size;
      } catch (error) {
        if (!fromManifest || !isS3NotFound(error)) throw error;
        missing.push(base ? key.slice(base.length + 1) : key);
        continue;
      }
      if (options?.restoreModes) {
        await fs.chmod(localPath, S3_RESTORED_FILE_MODE);
        for (let dir = path.dirname(localPath); !readyDirs.has(dir); dir = path.dirname(dir)) {
          await fs.chmod(dir, S3_RESTORED_DIR_MODE);
          readyDirs.add(dir);
        }
      }
      fileCount += 1;
      if (singleFile) treePath = localPath;
    }
    if (missing.length > 0) {
      const text = [
        `${missing.length} of ${keys.length} file(s) of this backup are missing from s3://${bucket}/${base}:`,
        ...formatCappedList(missing),
      ].join('\n');
      if (!options?.tree?.allowMissing || fileCount === 0) throw new Error(text);
      warnings.push(`WARNING: ${text}\nThe other files were restored.`);
    }
    return { fileCount, totalSize, treePath, warnings };
  });
}

export type S3TopLevelArtifact = {
  key: string;
  /** Basename of the object key. */
  name: string;
  lastModifiedMs: number;
};

/**
 * Backup artifact objects directly under a prefix (not nested version dirs),
 * exactly what age-based file retention considers. Shared with the preview.
 */
export async function listS3TopLevelArtifacts(
  profile: S3ProfileConfig,
  prefix: string
): Promise<S3TopLevelArtifact[]> {
  const objects = await listObjectsUnderPrefix(profile, prefix);
  const base = normalizeS3Prefix(prefix);
  const artifacts: S3TopLevelArtifact[] = [];
  for (const obj of objects) {
    const rel = base ? obj.key.slice(base.length).replace(/^\//, '') : obj.key;
    if (rel.length === 0 || rel.includes('/')) continue;
    const name = path.posix.basename(obj.key);
    if (!isBackupArtifactFileName(name)) continue;
    artifacts.push({ key: obj.key, name, lastModifiedMs: obj.lastModifiedMs });
  }
  return artifacts;
}

/**
 * Age-based file retention for objects directly under a prefix (not nested version dirs).
 * Object "name" is the basename of the key.
 */
export async function cleanupS3FileRetention(
  profile: S3ProfileConfig,
  prefix: string,
  options: {
    maxAge: number;
    unit: RetentionAgeUnit;
    minKeep: number;
    listSourceNames?: SourceNamesLister;
    foreignNames?: ReadonlySet<string>;
  }
): Promise<FileCleanupResult> {
  const allArtifacts = await listS3TopLevelArtifacts(profile, prefix);
  const { listSourceNames, foreignNames, ...policy } = options;
  const artifacts = foreignNames
    ? allArtifacts.filter((artifact) => !foreignNames.has(artifact.name))
    : allArtifacts;
  const omittedForeign = foreignNames
    ? allArtifacts
        .filter((artifact) => foreignNames.has(artifact.name))
        .map((artifact) => artifact.name)
        .sort()
    : [];
  const plan = await planFileRetentionWithSource(
    artifacts.map((artifact) => ({
      name: artifact.name,
      mtimeMs: artifact.lastModifiedMs,
    })),
    policy,
    listSourceNames
  );
  const nameSet = new Set(plan.delete);
  const doomed = artifacts.filter((artifact) => nameSet.has(artifact.name));
  const result = await deleteObjectsByKeys(
    profile,
    doomed.map((artifact) => artifact.key)
  );
  const gone = new Set(result.deletedKeys);
  const cleanup: FileCleanupResult = {
    deleted: doomed.filter((artifact) => gone.has(artifact.key)).map((artifact) => artifact.name),
    failures: result.errors.length > 0 ? [describeS3DeleteErrors(result.errors)] : [],
  };
  if (foreignNames) cleanup.omittedForeign = omittedForeign;
  return cleanup;
}

/**
 * Keep newest N version prefixes (immediate children under base prefix).
 */
export async function cleanupS3OldVersions(
  profile: S3ProfileConfig,
  basePrefix: string,
  versionsToKeep: number
): Promise<{ deleted: number; names: string[] }> {
  const versions = await listVersionPrefixes(profile, basePrefix);
  if (versions.length <= versionsToKeep) {
    return { deleted: 0, names: [] };
  }
  // Prefer sort by name (YYYY-MM-DD_HH-mm-ss) then mtime
  const sorted = [...versions].sort((a, b) => {
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return a.lastModifiedMs - b.lastModifiedMs;
  });
  const toRemove = sorted.slice(0, Math.max(0, sorted.length - versionsToKeep));
  let deleted = 0;
  for (const version of toRemove) {
    deleted += await deletePrefix(profile, version.prefix);
  }
  return { deleted, names: toRemove.map((v) => v.name) };
}

/** Format artifact path for history: s3://bucket/key-or-prefix (`s3://bucket` for the bucket root) */
export function formatS3ArtifactPath(bucket: string, keyOrPrefix: string): string {
  const key = normalizeS3Prefix(keyOrPrefix);
  return key ? `s3://${bucket}/${key}` : `s3://${bucket}`;
}

export function parseS3ArtifactPath(artifactPath: string): {
  bucket: string;
  key: string;
} | null {
  const match = /^s3:\/\/([^/]+)(?:\/([^]*))?$/.exec(artifactPath.trim());
  if (!match) return null;
  // An empty key is a tree stored at the bucket root.
  return { bucket: match[1], key: match[2] ?? '' };
}
