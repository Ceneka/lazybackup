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
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import http from 'http';
import https from 'https';
import path from 'path';
import { pipeline } from 'stream/promises';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import { bandwidthLimitBytesPerSecond } from '@/lib/backup/bandwidth';
import { createThrottledReadStream } from '@/lib/net/throttle';
import {
  planFileRetentionWithSource,
  isBackupArtifactFileName,
  type FileCleanupResult,
  type RetentionAgeUnit,
  type SourceNamesLister,
} from '@/lib/backup/file-retention';
import { confineRelativePath } from '@/lib/backup/local-paths';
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
};

/**
 * Collect regular files under `rootDir` for an S3 upload. Symlinks are not
 * followed: they are reported instead of silently disappearing from the
 * backup (an S3 path backup cannot preserve them). `excludePatterns` uses the
 * same rsync-style syntax as path transfers; excluded directories are not
 * descended into.
 */
export async function listLocalFilesForS3Upload(
  rootDir: string,
  options?: { excludePatterns?: string[] }
): Promise<{
  files: string[];
  skippedSymlinks: string[];
}> {
  const results: string[] = [];
  const skippedSymlinks: string[] = [];
  const isExcluded = createExcludeMatcher(options?.excludePatterns ?? []);
  async function walk(current: string) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      const isDirectory = entry.isDirectory();
      if (isExcluded(rel, isDirectory)) continue;
      if (entry.isSymbolicLink()) {
        skippedSymlinks.push(rel);
      } else if (isDirectory) {
        await walk(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  }
  await walk(rootDir);
  return { files: results, skippedSymlinks };
}

export async function uploadDirectory(
  profile: S3ProfileConfig,
  localDir: string,
  prefix: string,
  options?: {
    bandwidthLimitKbps?: number | null;
    signal?: AbortSignal;
    excludePatterns?: string[];
  }
): Promise<S3UploadDirectoryResult> {
  const { files, skippedSymlinks } = await listLocalFilesForS3Upload(localDir, {
    excludePatterns: options?.excludePatterns,
  });
  const basePrefix = normalizeS3Prefix(prefix);
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, async (client) => {
    let totalSize = 0;
    for (const file of files) {
      options?.signal?.throwIfAborted();
      const rel = path.relative(localDir, file).split(path.sep).join('/');
      const key = joinS3Key(basePrefix, rel);
      // Plain path trees are not archive landings: skipping the per-file HEAD
      // keeps a 10 000-file upload from issuing 10 000 extra requests.
      const result = await uploadFileWithClient(client, normalizedProfile, file, key, {
        ...options,
        verifyLanded: false,
      });
      totalSize += result.size;
    }
    return { fileCount: files.length, totalSize, skippedSymlinks };
  });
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
  return confineRelativePath(localDir, rel);
}

export async function downloadPrefix(
  profile: S3ProfileConfig,
  prefix: string,
  localDir: string,
  options?: { signal?: AbortSignal }
): Promise<{ fileCount: number; totalSize: number }> {
  const normalizedProfile = normalizeS3ProfileFields(profile);
  return withS3Client(normalizedProfile, async (client) => {
    const objects = await listObjectsUnderPrefixWithClient(
      client,
      normalizedProfile.bucket,
      prefix
    );
    if (objects.length === 0) {
      throw new Error(
        `No objects found under s3://${normalizedProfile.bucket}/${normalizeS3Prefix(prefix)}`
      );
    }
    await fs.mkdir(localDir, { recursive: true });
    let totalSize = 0;
    let fileCount = 0;
    for (const obj of objects) {
      options?.signal?.throwIfAborted();
      const localPath = confinedS3DownloadPath(localDir, obj.key, prefix);
      if (!localPath) continue;
      const downloaded = await downloadFileWithClient(
        client,
        normalizedProfile,
        obj.key,
        localPath,
        { signal: options?.signal }
      );
      totalSize += downloaded.size;
      fileCount += 1;
    }
    return { fileCount, totalSize };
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
  }
): Promise<FileCleanupResult> {
  const artifacts = await listS3TopLevelArtifacts(profile, prefix);
  const { listSourceNames, ...policy } = options;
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
  return {
    deleted: doomed.filter((artifact) => gone.has(artifact.key)).map((artifact) => artifact.name),
    failures: result.errors.length > 0 ? [describeS3DeleteErrors(result.errors)] : [],
  };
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

/** Format artifact path for history: s3://bucket/key-or-prefix */
export function formatS3ArtifactPath(bucket: string, keyOrPrefix: string): string {
  const key = normalizeS3Prefix(keyOrPrefix);
  return key ? `s3://${bucket}/${key}` : `s3://${bucket}`;
}

export function parseS3ArtifactPath(artifactPath: string): {
  bucket: string;
  key: string;
} | null {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(artifactPath.trim());
  if (!match) return null;
  return { bucket: match[1], key: match[2] };
}
