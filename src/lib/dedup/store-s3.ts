/**
 * S3-compatible chunk store backend.
 *
 * One S3 client per store, lazy: private-endpoint policy still goes through
 * `createS3Client` unless a test injects a fake client factory. Chunks are
 * single PutObject calls with `ChecksumSHA256` (no HEAD per chunk); providers
 * that reject checksum headers are retried once without them and the decision
 * is remembered for the rest of the store's lifetime.
 */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { createHash } from 'crypto';
import { normalizeS3Prefix } from '@/lib/backup/destination';
import { createS3Client, sha256HexToBase64, isChecksumUnsupportedError, type S3ProfileConfig } from '@/lib/s3';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { joinS3Key } from '@/lib/s3';
import {
  CHUNK_STORE_DIR,
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeChunkFileName,
  assertSafeManifestRelPath,
  isChunkManifestName,
  isSafeChunkFileName,
} from './manifest';
import {
  ChunkMissingError,
  isChunkMissingError,
  type ChunkInfo,
  type ChunkStore,
} from './store';

export type S3ChunkStoreOptions = {
  profile: S3ProfileConfig;
  /** Base prefix where manifests live; chunks go under `<prefix>/.lazybackup-chunks`. */
  prefix?: string | null;
  /** Injectable client factory for tests (defaults to `createS3Client`). */
  createClient?: (profile: S3ProfileConfig) => Promise<S3Client>;
  label?: string;
};

type ListedObject = { key: string; size: number; lastModifiedMs: number };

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

export class S3ChunkStore implements ChunkStore {
  readonly label: string;
  readonly basePrefix: string;
  readonly storePrefix: string;
  private readonly profile: S3ProfileConfig;
  private readonly createClientFactory: (profile: S3ProfileConfig) => Promise<S3Client>;
  private clientPromise: Promise<S3Client> | null = null;
  private checksumDisabled = false;

  constructor(options: S3ChunkStoreOptions) {
    this.profile = normalizeS3ProfileFields(options.profile);
    this.basePrefix = normalizeS3Prefix(options.prefix ?? '');
    this.storePrefix = joinS3Key(this.basePrefix, CHUNK_STORE_DIR);
    this.createClientFactory = options.createClient ?? ((profile) => createS3Client(profile));
    this.label =
      options.label ??
      (this.basePrefix
        ? `s3://${this.profile.bucket}/${this.basePrefix}`
        : `s3://${this.profile.bucket}`);
  }

  private getClient(): Promise<S3Client> {
    if (!this.clientPromise) {
      this.clientPromise = Promise.resolve()
        .then(() => this.createClientFactory(this.profile))
        .catch((error) => {
          this.clientPromise = null;
          throw error;
        });
    }
    return this.clientPromise;
  }

  private chunkKey(name: string): string {
    assertSafeChunkFileName(name);
    return joinS3Key(this.storePrefix, name);
  }

  private manifestKey(relPath: string): string {
    assertSafeManifestRelPath(relPath);
    return joinS3Key(this.basePrefix, relPath);
  }

  private async putBytes(
    key: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const client = await this.getClient();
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
        return;
      }
      throw error;
    }
  }

  private async listAll(
    prefix: string,
    delimiter: string | undefined,
    signal?: AbortSignal
  ): Promise<{ objects: ListedObject[]; commonPrefixes: string[] }> {
    const client = await this.getClient();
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
        });
      }
      for (const cp of result.CommonPrefixes ?? []) {
        if (cp.Prefix) commonPrefixes.push(cp.Prefix);
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return { objects, commonPrefixes };
  }

  async listChunks(signal?: AbortSignal): Promise<Map<string, ChunkInfo>> {
    signal?.throwIfAborted();
    const { objects } = await this.listAll(`${this.storePrefix}/`, undefined, signal);
    const result = new Map<string, ChunkInfo>();
    for (const obj of objects) {
      if (!obj.key.startsWith(`${this.storePrefix}/`)) continue;
      const name = obj.key.slice(this.storePrefix.length + 1);
      if (!isSafeChunkFileName(name)) continue;
      result.set(name, { size: obj.size, mtimeMs: obj.lastModifiedMs });
    }
    return result;
  }

  async putChunk(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.putBytes(this.chunkKey(name), bytes, signal);
  }

  async flush(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
  }

  async readChunk(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const key = this.chunkKey(name);
    const client = await this.getClient();
    try {
      const result = await client.send(
        new GetObjectCommand({ Bucket: this.profile.bucket, Key: key }),
        { abortSignal: signal }
      );
      if (!result.Body) {
        throw new ChunkMissingError(name, this.label);
      }
      if (
        typeof result.ContentLength === 'number' &&
        result.ContentLength > MAX_STORED_CHUNK_BYTES
      ) {
        throw new Error(
          `Stored chunk ${name} in ${this.label} is too large (${result.ContentLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
        );
      }
      return await readBoundedS3Body(
        result.Body,
        MAX_STORED_CHUNK_BYTES,
        `Stored chunk ${name} in ${this.label}`
      );
    } catch (error) {
      if (error instanceof ChunkMissingError) throw error;
      if (isChunkMissingError(error)) throw new ChunkMissingError(name, this.label);
      throw error;
    }
  }

  async deleteChunks(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (names.length === 0) return;
    const keys = names.map((name) => this.chunkKey(name));
    const client = await this.getClient();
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
        throw new Error(`Failed to delete chunk objects from ${this.label}: ${detail}`);
      }
    }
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
    const client = await this.getClient();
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
    signal?.throwIfAborted();
    const rootPrefix = this.basePrefix ? `${this.basePrefix}/` : '';
    const root = await this.listAll(rootPrefix, '/', signal);
    const manifests = new Set<string>();
    for (const obj of root.objects) {
      const rel = obj.key.slice(rootPrefix.length);
      if (rel && !rel.includes('/') && isChunkManifestName(rel)) manifests.add(rel);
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
          manifests.add(`${childName}/${rel}`);
        }
      }
    }
    return [...manifests].sort();
  }

  async dispose(): Promise<void> {
    const promise = this.clientPromise;
    this.clientPromise = null;
    if (!promise) return;
    try {
      const client = await promise;
      client.destroy();
    } catch {
      // Client creation failed or was already torn down.
    }
  }
}

export function createS3ChunkStore(options: S3ChunkStoreOptions): S3ChunkStore {
  return new S3ChunkStore(options);
}
