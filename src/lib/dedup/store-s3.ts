/**
 * S3-compatible chunk store backend.
 *
 * One S3 client per store, lazy: the default leases the shared per-profile
 * client cache (`acquireS3Client`) and releases it on dispose; a test can
 * inject a fake client factory instead (that client is destroyed on dispose).
 * Packs are streamed with a single PutObject (`ContentLength` + `ChecksumSHA256` from the
 * pack id); indexes and manifests are small PutObject calls with checksums.
 * Providers that reject checksum headers are retried once without them and the
 * decision is remembered for the rest of the store's lifetime. Every upload is
 * size-checked with HEAD before it is considered stored (write-only
 * credentials that cannot HEAD are tolerated). Pack reads use one bounded Range
 * GetObject per requested range.
 */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import {
  acquireS3Client,
  sha256HexToBase64,
  isChecksumUnsupportedError,
  type S3ProfileConfig,
} from '@/lib/s3';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { joinS3Key } from '@/lib/s3';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  assertSafeManifestRelPath,
  isChunkManifestName,
} from './manifest';
import {
  INDEX_DIR,
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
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
import {
  ChunkMissingError,
  isChunkMissingError,
  type ChunkStore,
  type StoreObjectInfo,
} from './store';

export type S3ChunkStoreOptions = {
  profile: S3ProfileConfig;
  /** Base prefix where manifests live; chunks go under `<prefix>/.lazybackup-chunks`. */
  prefix?: string | null;
  /** Injectable client factory for tests (defaults to the shared client cache). */
  createClient?: (profile: S3ProfileConfig) => Promise<S3Client>;
  label?: string;
};

type ListedObject = { key: string; size: number; lastModifiedMs: number; etag?: string };

type BoundedBody = {
  transformToWebStream?: () => ReadableStream<Uint8Array>;
  transformToByteArray?: () => Promise<Uint8Array>;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
};

/**
 * Read an S3 response body with a hard byte cap, cancelling the stream as
 * soon as the limit is exceeded (never buffer an unbounded object).
 */
export async function readBoundedS3Body(
  body: unknown,
  maxBytes: number,
  description: string
): Promise<Uint8Array> {
  const value = body as BoundedBody;
  const tooLarge = () =>
    new Error(`${description} exceeds maximum size of ${maxBytes} bytes`);
  if (typeof value.transformToWebStream === 'function') {
    const reader = value.transformToWebStream().getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          break;
        }
        if (!next.value) continue;
        const bytes = Buffer.from(next.value);
        total += bytes.byteLength;
        if (total > maxBytes) throw tooLarge();
        chunks.push(bytes);
      }
    } catch (error) {
      if (!done) await reader.cancel().catch(() => {});
      throw error;
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof value[Symbol.asyncIterator] === 'function') {
    const iterator = value[Symbol.asyncIterator]!();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        const piece = next.value;
        const bytes =
          typeof piece === 'string'
            ? Buffer.from(piece)
            : Buffer.from(piece as Uint8Array);
        total += bytes.byteLength;
        if (total > maxBytes) throw tooLarge();
        chunks.push(bytes);
      }
    } catch (error) {
      await iterator.return?.().catch(() => {});
      throw error;
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof value.transformToByteArray === 'function') {
    const bytes = await value.transformToByteArray();
    if (bytes.byteLength > maxBytes) throw tooLarge();
    return bytes;
  }
  throw new Error(`${description}: S3 response body is not readable`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class S3ChunkStore implements ChunkStore {
  readonly label: string;
  readonly basePrefix: string;
  readonly storePrefix: string;
  private readonly profile: S3ProfileConfig;
  private readonly createClientFactory?: (profile: S3ProfileConfig) => Promise<S3Client>;
  private clientPromise: Promise<{ client: S3Client; release: () => void }> | null = null;
  private checksumDisabled = false;

  constructor(options: S3ChunkStoreOptions) {
    this.profile = normalizeS3ProfileFields(options.profile);
    this.basePrefix = normalizeS3Prefix(options.prefix ?? '');
    this.storePrefix = joinS3Key(this.basePrefix, CHUNK_STORE_DIR);
    this.createClientFactory = options.createClient;
    this.label =
      options.label ??
      (this.basePrefix
        ? `s3://${this.profile.bucket}/${this.basePrefix}`
        : `s3://${this.profile.bucket}`);
  }

  private getClient(): Promise<{ client: S3Client; release: () => void }> {
    if (!this.clientPromise) {
      this.clientPromise = Promise.resolve()
        .then(async () => {
          if (this.createClientFactory) {
            const client = await this.createClientFactory(this.profile);
            return {
              client,
              release: () => {
                try {
                  client.destroy();
                } catch {
                  // A failed destroy must not break dispose.
                }
              },
            };
          }
          return acquireS3Client(this.profile);
        })
        .catch((error) => {
          this.clientPromise = null;
          throw error;
        });
    }
    return this.clientPromise;
  }

  private packKey(packId: string): string {
    assertPackId(packId);
    return joinS3Key(this.storePrefix, PACKS_DIR, packFileName(packId));
  }

  private indexKey(name: string): string {
    assertSafeIndexName(name);
    return joinS3Key(this.storePrefix, INDEX_DIR, name);
  }

  private manifestKey(relPath: string): string {
    assertSafeManifestRelPath(relPath);
    return joinS3Key(this.basePrefix, relPath);
  }

  private async verifyUploadedSize(
    key: string,
    expectedSize: number,
    description: string,
    signal?: AbortSignal
  ): Promise<void> {
    const { client } = await this.getClient();
    let head: { ContentLength?: number } = {};
    try {
      head = await client.send(
        new HeadObjectCommand({ Bucket: this.profile.bucket, Key: key }),
        { abortSignal: signal }
      );
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      if (status === 403) return;
      throw error;
    }
    if (typeof head.ContentLength === 'number' && head.ContentLength !== expectedSize) {
      throw new Error(
        `S3 upload verification failed for ${description}: expected ${expectedSize} bytes, the object has ${head.ContentLength}`
      );
    }
  }

  private async putBytes(
    key: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const { client } = await this.getClient();
    const withChecksum = !this.checksumDisabled;
    const baseInput = {
      Bucket: this.profile.bucket,
      Key: key,
      Body: bytes,
      ContentLength: bytes.byteLength,
    };
    const send = (checksum: boolean) =>
      client.send(
        new PutObjectCommand(
          checksum
            ? {
                ...baseInput,
                ChecksumSHA256: sha256HexToBase64(
                  createHash('sha256').update(bytes).digest('hex')
                ),
              }
            : baseInput
        ),
        { abortSignal: signal }
      );
    try {
      await send(withChecksum);
    } catch (error) {
      if (withChecksum && !signal?.aborted && isChecksumUnsupportedError(error)) {
        // Remember the provider decision: every later object skips checksum
        // headers instead of paying a rejected request first.
        this.checksumDisabled = true;
        await send(false);
      } else {
        throw error;
      }
    }
    await this.verifyUploadedSize(
      key,
      bytes.byteLength,
      `s3://${this.profile.bucket}/${key}`,
      signal
    );
  }

  async putPack(
    packId: string,
    localFilePath: string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const key = this.packKey(packId);
    const packName = packFileName(packId);
    const stat = await fs.stat(localFilePath);
    if (stat.size > MAX_PACK_BYTES) {
      throw new Error(
        `Pack ${packName} exceeds maximum size of ${MAX_PACK_BYTES} bytes (${stat.size} bytes)`
      );
    }
    const { client } = await this.getClient();
    const withChecksum = !this.checksumDisabled;

    const send = (checksum: boolean) => {
      const body = createReadStream(localFilePath);
      const request = client.send(
        new PutObjectCommand({
          Bucket: this.profile.bucket,
          Key: key,
          Body: body,
          ContentLength: stat.size,
          ...(checksum ? { ChecksumSHA256: sha256HexToBase64(packId) } : {}),
        }),
        { abortSignal: signal }
      );
      return { body, request };
    };

    let first: ReturnType<typeof send> | null = null;
    try {
      first = send(withChecksum);
      await first.request;
    } catch (error) {
      first?.body.destroy();
      if (withChecksum && !signal?.aborted && isChecksumUnsupportedError(error)) {
        this.checksumDisabled = true;
        let retry: ReturnType<typeof send> | null = null;
        try {
          retry = send(false);
          await retry.request;
        } catch (retryError) {
          retry?.body.destroy();
          throw retryError;
        }
      } else {
        throw error;
      }
    }
    await this.verifyUploadedSize(
      key,
      stat.size,
      `pack ${packName} (s3://${this.profile.bucket}/${key})`,
      signal
    );
  }

  private async listAll(
    prefix: string,
    delimiter: string | undefined,
    signal?: AbortSignal
  ): Promise<{ objects: ListedObject[]; commonPrefixes: string[] }> {
    const { client } = await this.getClient();
    const objects: ListedObject[] = [];
    const commonPrefixes: string[] = [];
    let continuationToken: string | undefined;
    do {
      signal?.throwIfAborted();
      const result = await client.send(
        new ListObjectsV2Command({
          Bucket: this.profile.bucket,
          Prefix: prefix || undefined,
          ...(delimiter ? { Delimiter: delimiter } : {}),
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }),
        { abortSignal: signal }
      );
      for (const obj of result.Contents ?? []) {
        if (!obj.Key || obj.Key.endsWith('/')) continue;
        objects.push({
          key: obj.Key,
          size: obj.Size ?? 0,
          lastModifiedMs: obj.LastModified?.getTime() ?? 0,
          ...(obj.ETag ? { etag: obj.ETag } : {}),
        });
      }
      for (const cp of result.CommonPrefixes ?? []) {
        if (cp.Prefix) commonPrefixes.push(cp.Prefix);
      }
      if (result.IsTruncated && !result.NextContinuationToken) {
        // A partial listing must never look complete (GC orphan detection and
        // the index cache prune both rely on it).
        throw new Error(
          `S3 listing of ${prefix || '/'} in ${this.label} was truncated without a continuation token`
        );
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return { objects, commonPrefixes };
  }

  private async listSubdir(dir: 'packs' | 'index', signal?: AbortSignal): Promise<ListedObject[]> {
    const prefix = `${joinS3Key(this.storePrefix, dir)}/`;
    const { objects } = await this.listAll(prefix, undefined, signal);
    const out: ListedObject[] = [];
    for (const obj of objects) {
      if (!obj.key.startsWith(prefix)) continue;
      const rest = obj.key.slice(prefix.length);
      if (!rest || rest.includes('/')) continue;
      out.push({ ...obj, key: rest });
    }
    return out;
  }

  async listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const objects = await this.listSubdir('packs', signal);
    const result: StoreObjectInfo[] = [];
    for (const obj of objects) {
      const packId = packIdFromPackFileName(obj.key);
      if (!packId) continue;
      result.push({ name: packId, size: obj.size, mtimeMs: obj.lastModifiedMs });
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const objects = await this.listSubdir('index', signal);
    const result: StoreObjectInfo[] = [];
    for (const obj of objects) {
      if (!isSafeIndexName(obj.key)) continue;
      result.push({
        name: obj.key,
        size: obj.size,
        mtimeMs: obj.lastModifiedMs,
        ...(obj.etag ? { etag: obj.etag } : {}),
      });
    }
    result.sort((a, b) => a.name.localeCompare(b.name));
    return result;
  }

  async putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.putBytes(this.indexKey(name), bytes, signal);
  }

  async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const key = this.indexKey(name);
    const { client } = await this.getClient();
    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: this.profile.bucket, Key: key }),
        { abortSignal: signal }
      );
      if (!result.Body) {
        throw new ChunkMissingError(name, this.label, 'index');
      }
      if (
        typeof result.ContentLength === 'number' &&
        result.ContentLength > MAX_INDEX_BYTES
      ) {
        throw new Error(
          `Chunk index ${name} in ${this.label} exceeds maximum size of ${MAX_INDEX_BYTES} bytes (${result.ContentLength} bytes)`
        );
      }
      return await readBoundedS3Body(
        result.Body,
        MAX_INDEX_BYTES,
        `Chunk index ${name} in ${this.label}`
      );
    } catch (error) {
      if (error instanceof ChunkMissingError) throw error;
      if (isChunkMissingError(error)) throw new ChunkMissingError(name, this.label, 'index');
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
    if (ranges.length === 0) return [];
    const key = this.packKey(packId);
    const packName = packFileName(packId);
    const { client } = await this.getClient();
    const results: Uint8Array[] = [];
    for (const range of ranges) {
      signal?.throwIfAborted();
      let result: { Body?: unknown };
      try {
        result = (await client.send(
          new GetObjectCommand({
            Bucket: this.profile.bucket,
            Key: key,
            Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
          }),
          { abortSignal: signal }
        )) as unknown as { Body?: unknown };
      } catch (error) {
        if (isChunkMissingError(error)) {
          throw new ChunkMissingError(packName, this.label, 'pack');
        }
        throw error;
      }
      const body = result.Body;
      if (!body) {
        throw new ChunkMissingError(packName, this.label, 'pack');
      }
      const description = `Pack ${packName} range ${range.offset}+${range.length} in ${this.label}`;
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedS3Body(body, range.length, description);
      } catch (error) {
        if (/exceeds maximum size/i.test(describeError(error))) {
          throw new Error(`${description} integrity check failed: ${describeError(error)}`);
        }
        throw error;
      }
      if (bytes.byteLength !== range.length) {
        throw new Error(
          `${description} integrity check failed: expected exactly ${range.length} bytes, got ${bytes.byteLength}`
        );
      }
      results.push(bytes);
    }
    return results;
  }

  private async deleteKeys(
    keys: string[],
    what: string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (keys.length === 0) return;
    const { client } = await this.getClient();
    for (let i = 0; i < keys.length; i += 1000) {
      signal?.throwIfAborted();
      const batch = keys.slice(i, i + 1000);
      const result = await client.send(
        new DeleteObjectsCommand({
          Bucket: this.profile.bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: true,
          },
        }),
        { abortSignal: signal }
      );
      if (result.Errors && result.Errors.length > 0) {
        const detail = result.Errors.map((e) => `${e.Key}: ${e.Code ?? e.Message ?? 'error'}`).join(
          ', '
        );
        throw new Error(`Failed to delete ${what} from ${this.label}: ${detail}`);
      }
    }
  }

  async deletePacks(packIds: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const packId of packIds) assertPackId(packId);
    const keys = packIds.map((packId) => this.packKey(packId));
    await this.deleteKeys(keys, 'packs', signal);
  }

  async deleteIndexes(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) assertSafeIndexName(name);
    const keys = names.map((name) => this.indexKey(name));
    await this.deleteKeys(keys, 'chunk indexes', signal);
  }

  async putManifest(
    relPath: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    await this.putBytes(this.manifestKey(relPath), bytes, signal);
  }

  async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const key = this.manifestKey(relPath);
    const { client } = await this.getClient();
    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: this.profile.bucket, Key: key }),
        { abortSignal: signal }
      );
      if (!result.Body) {
        throw new Error(`Empty body for s3://${this.profile.bucket}/${key}`);
      }
      if (
        typeof result.ContentLength === 'number' &&
        result.ContentLength > MAX_MANIFEST_BYTES
      ) {
        throw new Error(
          `Chunk manifest ${relPath} in ${this.label} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (${result.ContentLength} bytes)`
        );
      }
      return await readBoundedS3Body(
        result.Body,
        MAX_MANIFEST_BYTES,
        `Chunk manifest ${relPath} in ${this.label}`
      );
    } catch (error) {
      if (isChunkMissingError(error)) {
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
    return (await this.listManifestInfos(signal)).map((info) => info.name);
  }

  /** Manifests at depth 1 and 2 with size, LastModified and ETag (sorted by rel path). */
  async listManifestInfos(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const rootPrefix = this.basePrefix ? `${this.basePrefix}/` : '';
    const root = await this.listAll(rootPrefix, '/', signal);
    const manifests = new Map<string, StoreObjectInfo>();
    const add = (rel: string, obj: ListedObject) => {
      manifests.set(rel, {
        name: rel,
        size: obj.size,
        mtimeMs: obj.lastModifiedMs,
        ...(obj.etag ? { etag: obj.etag } : {}),
      });
    };
    for (const obj of root.objects) {
      const rel = obj.key.slice(rootPrefix.length);
      if (rel && !rel.includes('/') && isChunkManifestName(rel)) add(rel, obj);
    }
    for (const commonPrefix of root.commonPrefixes) {
      const childName = commonPrefix.slice(rootPrefix.length).replace(/\/+$/, '');
      if (
        !childName ||
        childName.includes('/') ||
        childName === CHUNK_STORE_DIR ||
        childName.startsWith('.')
      ) {
        continue;
      }
      const childPrefix = commonPrefix.endsWith('/') ? commonPrefix : `${commonPrefix}/`;
      const child = await this.listAll(childPrefix, '/', signal);
      for (const obj of child.objects) {
        if (!obj.key.startsWith(childPrefix)) continue;
        const rel = obj.key.slice(childPrefix.length);
        if (rel && !rel.includes('/') && isChunkManifestName(rel)) {
          add(`${childName}/${rel}`, obj);
        }
      }
    }
    return [...manifests.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
  }

  async sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    const now = Date.now();
    const keysToDelete: string[] = [];
    for (const dir of ['packs', 'index'] as const) {
      const prefix = `${joinS3Key(this.storePrefix, dir)}/`;
      const objects = await this.listSubdir(dir, signal);
      for (const obj of objects) {
        if (!isStoreTempFileName(obj.key)) continue;
        if (now - obj.lastModifiedMs < olderThanMs) continue;
        keysToDelete.push(`${prefix}${obj.key}`);
      }
    }
    if (keysToDelete.length > 0) {
      await this.deleteKeys(keysToDelete, 'stale temp objects', signal);
    }
    return keysToDelete.length;
  }

  async dispose(): Promise<void> {
    const promise = this.clientPromise;
    this.clientPromise = null;
    if (!promise) return;
    try {
      const { release } = await promise;
      release();
    } catch {
      // Client creation failed or was already torn down.
    }
  }
}

export function createS3ChunkStore(options: S3ChunkStoreOptions): S3ChunkStore {
  return new S3ChunkStore(options);
}
