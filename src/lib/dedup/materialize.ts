/**
 * Materialize a chunked artifact back into its plain `.gz` bytes.
 *
 * Two phases:
 *
 * - {@link planChunkedArtifact} reads and verifies the manifest (sha256,
 *   parser, sealed metadata), lists packs and indexes and resolves every chunk
 *   id to a pack range. Every "cannot restore this" error (missing chunk,
 *   unreadable/undecryptable index, missing identities, invalid manifest) is
 *   thrown here, before a single byte is emitted.
 * - `plan.open()` streams the stored gzip members (decrypted for age) in
 *   manifest order. Consecutive chunks that sit in the same pack at contiguous
 *   offsets are fetched as one range (≤ 32 MiB) with a bounded prefetch; every
 *   chunk is verified (gunzip, and chunk id hash when unencrypted) before it is
 *   emitted, and the total raw size and `contentSha256` are checked at the end.
 *   The last chunk is held back until those final checks passed, so a stream
 *   that fails for any reason delivers strictly fewer raw bytes than
 *   `rawSize`: a consumer that ends cleanly has the complete, verified bytes.
 *   A plan can be opened more than once (verify pass + restore pass) without
 *   reading the indexes again.
 *
 * {@link materializeChunkedArtifact} writes one pass to a file. The result is a
 * valid multi-member gzip equivalent to the original artifact, so existing
 * restore code can consume it unchanged.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { gunzipSync } from 'zlib';
import { encryptLocalFile } from '@/lib/crypto/files';
import { CHUNKER_TAR_MEMBER_V1 } from './chunker';
import { mapWithConcurrency } from './concurrency';
import {
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeManifestRelPath,
  parseChunkManifest,
  parseSealedChunkMetadata,
  type ChunkManifest,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
  type ChunkIndex,
} from './pack-index';
import {
  ChunkMissingError,
  isChunkMissingError,
  type ChunkStore,
} from './store';
import { readIndexDecoded } from './index-cache';

const PREFETCH_CONCURRENCY = 4;
const INDEX_READ_CONCURRENCY = 8;
const MAX_READ_RANGE_BYTES = 32 * 1024 * 1024; // 32 MiB

export type PlanChunkedArtifactOptions = {
  store: ChunkStore;
  manifestRelPath: string;
  expectedManifestSha256?: string | null;
  /** Already-read manifest bytes (verified by the caller); avoids a second read. */
  manifestBytes?: Uint8Array;
  /** Age identities needed to decrypt chunks/indexes/sealed metadata (encrypted manifests). */
  identities?: string[];
  signal?: AbortSignal;
  /** Ranges fetched ahead of the one being emitted (default 4). */
  concurrency?: number;
};

export type OpenChunkedArtifactOptions = {
  signal?: AbortSignal;
  /** Map an error before it is used to destroy the stream (e.g. restore errors). */
  mapError?: (error: unknown) => Error;
};

export type ChunkedArtifactPlan = {
  manifest: ChunkManifest;
  archiveName: string;
  encrypted: boolean;
  /** Plaintext bytes after gunzip (sealed for encrypted manifests). */
  rawSize: number;
  contentSha256: string;
  /** Sum of the stored blob lengths of the planned ranges: what one pass reads. */
  storedBytes: number;
  /** Exact byte length `open()` emits when known (unencrypted: `storedBytes`). */
  emittedBytes: number | null;
  /** Stream the materialized `.gz` bytes (one verified pass over the chunk store). */
  open: (options?: OpenChunkedArtifactOptions) => Readable;
};

export type MaterializeChunkedArtifactOptions = PlanChunkedArtifactOptions & {
  outputDir: string;
  /** Encrypted manifests: also encrypt the materialized `.gz` to `<archive>.age`. */
  reencryptRecipients?: string[];
};

export type MaterializeChunkedArtifactResult = {
  localPath: string;
  archiveName: string;
  manifest: ChunkManifest;
};

type ChunkLocation = { packId: string; offset: number; length: number };

type UnreadableIndex = { name: string; error: string };

type PlannedBlob = { id: string; offsetInRange: number; length: number };

type PlannedRange = {
  packId: string;
  offset: number;
  length: number;
  blobs: PlannedBlob[];
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function chunkMissingMessage(id: string, manifestRelPath: string, label: string): string {
  return `Chunk ${id} referenced by ${manifestRelPath} is missing from ${label}`;
}

async function decryptAgeBytes(
  bytes: Uint8Array,
  identities: string[]
): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

/**
 * Read + verify the manifest and resolve every chunk to a pack range. Throws
 * every planning error (missing chunk, unreadable index, missing identities,
 * invalid manifest) before any byte is emitted.
 */
export async function planChunkedArtifact(
  options: PlanChunkedArtifactOptions
): Promise<ChunkedArtifactPlan> {
  const { store, manifestRelPath, expectedManifestSha256, identities } = options;
  options.signal?.throwIfAborted();
  assertSafeManifestRelPath(manifestRelPath);

  const manifestBytes =
    options.manifestBytes ??
    (await store.readManifest(manifestRelPath, options.signal));
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Chunk manifest ${manifestRelPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
    );
  }
  const actualManifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
  if (expectedManifestSha256 != null) {
    const expected = expectedManifestSha256.trim().toLowerCase();
    if (expected !== actualManifestSha256) {
      throw new Error(
        `Chunk manifest integrity check failed for ${manifestRelPath}: expected sha256 ${expected}, got ${actualManifestSha256}`
      );
    }
  }

  let manifest: ChunkManifest;
  try {
    manifest = parseChunkManifest(manifestBytes);
  } catch (error) {
    throw new Error(`Invalid chunk manifest ${manifestRelPath}: ${describeError(error)}`);
  }

  const encrypted = manifest.encryption === 'age';
  let expectedContentSha256: string;
  let expectedRawSize: number;
  if (encrypted) {
    if (!identities || identities.length === 0) {
      throw new Error(
        `Chunk manifest ${manifestRelPath} is age-encrypted; age identities are required to materialize it`
      );
    }
    let sealedPlain: Buffer;
    try {
      sealedPlain = await decryptAgeBytes(
        Buffer.from(manifest.sealed!, 'base64'),
        identities
      );
    } catch (error) {
      throw new Error(
        `Failed to decrypt sealed chunk metadata for ${manifestRelPath}: ${describeError(error)}`
      );
    }
    let sealed: ReturnType<typeof parseSealedChunkMetadata>;
    try {
      sealed = parseSealedChunkMetadata(sealedPlain);
    } catch (error) {
      throw new Error(
        `Invalid sealed chunk metadata in ${manifestRelPath}: ${describeError(error)}`
      );
    }
    expectedContentSha256 = sealed.contentSha256;
    expectedRawSize = sealed.rawSize;
  } else {
    expectedContentSha256 = manifest.contentSha256!;
    expectedRawSize = manifest.rawSize!;
  }

  // Resolve chunk ids to pack ranges through the indexes of this manifest's
  // mode. Unreadable indexes are tolerated unless an id ends up unresolved.
  const manifestIdSet = new Set(manifest.chunks);
  const locations = new Map<string, ChunkLocation>();
  const unreadable: UnreadableIndex[] = [];

  const [packs, indexes] = await Promise.all([
    store.listPacks(options.signal),
    store.listIndexes(options.signal),
  ]);
  options.signal?.throwIfAborted();
  const packById = new Map(packs.map((pack) => [pack.name, pack]));
  const relevantIndexes = indexes
    .filter((info) => isSafeIndexName(info.name) && isEncryptedIndexName(info.name) === encrypted)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));

  type IndexOutcome =
    | { ok: true; packId: string; index: ChunkIndex }
    | { ok: false; name: string; error: string };
  const outcomes = await mapWithConcurrency(
    relevantIndexes,
    INDEX_READ_CONCURRENCY,
    async (info): Promise<IndexOutcome> => {
      options.signal?.throwIfAborted();
      const name = info.name;
      const packId = packIdFromIndexName(name)!;
      try {
        if (!packById.has(packId)) {
          throw new Error(`pack ${packId}.pack is missing`);
        }
        const pack = packById.get(packId)!;
        // A cached copy that fails any check is dropped and re-read once.
        const index = await readIndexDecoded(
          store,
          name,
          async (raw) => {
            let bytes: Uint8Array = raw;
            if (encrypted) {
              if (!identities || identities.length === 0) {
                throw new Error('age identities are required to decrypt the chunk index');
              }
              bytes = await decryptAgeBytes(bytes, identities);
              if (bytes.byteLength > MAX_INDEX_BYTES) {
                throw new Error(
                  `Chunk index ${name} exceeds maximum size of ${MAX_INDEX_BYTES} bytes`
                );
              }
            }
            const parsed = parseChunkIndex(bytes, {
              packId,
              encryption: encrypted ? 'age' : 'none',
            });
            if (parsed.packSize !== pack.size) {
              throw new Error(
                `packSize ${parsed.packSize} does not match pack size ${pack.size}`
              );
            }
            return parsed;
          },
          options.signal
        );
        return { ok: true, packId, index };
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return { ok: false, name, error: describeError(error) };
      }
    }
  );

  for (const outcome of outcomes) {
    if (!outcome.ok) {
      unreadable.push({ name: outcome.name, error: outcome.error });
      continue;
    }
    for (const [id, offset, length] of outcome.index.chunks) {
      if (!manifestIdSet.has(id) || locations.has(id)) continue;
      locations.set(id, { packId: outcome.packId, offset, length });
    }
  }

  const missingId = manifest.chunks.find((id) => !locations.has(id));
  if (missingId) {
    let message = chunkMissingMessage(missingId, manifestRelPath, store.label);
    if (unreadable.length > 0) {
      const details = unreadable
        .slice(0, 3)
        .map((entry) => `${entry.name}: ${entry.error}`)
        .join('; ');
      const suffix =
        unreadable.length > 3 ? `; … (${unreadable.length - 3} more)` : '';
      message += ` (${unreadable.length} unreadable chunk index(es): ${details}${suffix})`;
    }
    throw new Error(message);
  }

  const ranges: PlannedRange[] = [];
  let storedBytes = 0;
  for (const id of manifest.chunks) {
    const loc = locations.get(id)!;
    storedBytes += loc.length;
    const last = ranges[ranges.length - 1];
    if (
      last &&
      last.packId === loc.packId &&
      loc.offset === last.offset + last.length &&
      last.length + loc.length <= MAX_READ_RANGE_BYTES
    ) {
      last.blobs.push({
        id,
        offsetInRange: last.length,
        length: loc.length,
      });
      last.length += loc.length;
    } else {
      ranges.push({
        packId: loc.packId,
        offset: loc.offset,
        length: loc.length,
        blobs: [{ id, offsetInRange: 0, length: loc.length }],
      });
    }
  }

  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? PREFETCH_CONCURRENCY)
  );

  const open = (openOptions?: OpenChunkedArtifactOptions): Readable =>
    openPlannedStream({
      store,
      manifest,
      manifestRelPath,
      ranges,
      encrypted,
      identities,
      expectedRawSize,
      expectedContentSha256,
      concurrency,
      signal: openOptions?.signal,
      mapError: openOptions?.mapError,
    });

  return {
    manifest,
    archiveName: manifest.archive,
    encrypted,
    rawSize: expectedRawSize,
    contentSha256: expectedContentSha256,
    storedBytes,
    emittedBytes: encrypted ? null : storedBytes,
    open,
  };
}

function openPlannedStream(ctx: {
  store: ChunkStore;
  manifest: ChunkManifest;
  manifestRelPath: string;
  ranges: PlannedRange[];
  encrypted: boolean;
  identities?: string[];
  expectedRawSize: number;
  expectedContentSha256: string;
  concurrency: number;
  signal?: AbortSignal;
  mapError?: (error: unknown) => Error;
}): Readable {
  const {
    store,
    manifest,
    manifestRelPath,
    ranges,
    encrypted,
    identities,
    expectedRawSize,
    expectedContentSha256,
    concurrency,
  } = ctx;
  const memberChunker = manifest.chunker.algorithm === CHUNKER_TAR_MEMBER_V1.algorithm;
  // Internal controller: aborts in-flight range reads when the consumer
  // destroys the stream or the caller's signal fires.
  const controller = new AbortController();
  const signal = controller.signal;
  const onOuterAbort = () => controller.abort(ctx.signal?.reason);
  if (ctx.signal?.aborted) controller.abort(ctx.signal.reason);
  else ctx.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const detach = () => ctx.signal?.removeEventListener('abort', onOuterAbort);

  let started = false;
  let wakeReader: (() => void) | null = null;
  const prefetched = new Map<number, Promise<Uint8Array>>();

  const stream = new Readable({
    read() {
      if (!started) {
        started = true;
        void run();
        return;
      }
      const wake = wakeReader;
      wakeReader = null;
      wake?.();
    },
    destroy(error, callback) {
      detach();
      if (!signal.aborted) {
        controller.abort(error ?? new Error('Materialized artifact stream was closed'));
      }
      prefetched.clear();
      const wake = wakeReader;
      wakeReader = null;
      wake?.();
      callback(error);
    },
  });

  const throwIfStopped = () => {
    if (ctx.signal?.aborted) ctx.signal.throwIfAborted();
    signal.throwIfAborted();
  };

  const pushBytes = async (bytes: Buffer): Promise<void> => {
    throwIfStopped();
    if (stream.push(bytes)) return;
    await new Promise<void>((resolve) => {
      wakeReader = resolve;
    });
    throwIfStopped();
  };

  const run = async (): Promise<void> => {
    const contentHash = createHash('sha256');
    let totalRawBytes = 0;
    // Held back until the final size/content checks pass (see file header).
    let heldBack: Buffer | null = null;

    const processChunk = async (id: string, bytes: Uint8Array): Promise<void> => {
      throwIfStopped();
      if (bytes.byteLength > MAX_STORED_CHUNK_BYTES) {
        throw new Error(
          `Chunk integrity check failed: stored chunk ${id} in ${manifestRelPath} is too large (${bytes.byteLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
        );
      }
      let gzipBytes: Buffer;
      if (encrypted) {
        try {
          gzipBytes = await decryptAgeBytes(bytes, identities!);
        } catch (error) {
          throw new Error(
            `Chunk integrity check failed: chunk ${id} in ${manifestRelPath} could not be decrypted: ${describeError(error)}`
          );
        }
      } else {
        gzipBytes = Buffer.from(bytes);
      }

      const remainingRaw = expectedRawSize - totalRawBytes;
      if (remainingRaw <= 0) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: chunk ${id} exceeds expected raw size ${expectedRawSize}`
        );
      }
      const maxOutputLength = Math.min(manifest.chunker.max, remainingRaw);
      let rawBytes: Buffer;
      try {
        rawBytes = gunzipSync(gzipBytes, { maxOutputLength });
      } catch (error) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id} in ${manifestRelPath} is not a valid gzip member within the size limit: ${describeError(error)}`
        );
      }

      let rawDigest: Buffer | null = null;
      if (!encrypted || memberChunker) {
        rawDigest = createHash('sha256').update(rawBytes).digest();
      }
      if (!encrypted && rawDigest!.toString('hex') !== id) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id} in ${manifestRelPath} does not match its sha256 (${rawDigest!.toString('hex')})`
        );
      }

      const chunkLength = rawBytes.length;
      if (totalRawBytes + chunkLength > expectedRawSize) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: chunk ${id} exceeds expected raw size ${expectedRawSize}`
        );
      }
      if (memberChunker) {
        // tar-member-fastcdc-v1: contentSha256 = sha256(concat of each chunk's
        // 32-byte plaintext SHA-256 digest, in manifest order).
        contentHash.update(rawDigest!);
      } else {
        contentHash.update(rawBytes);
      }
      totalRawBytes += chunkLength;
      if (heldBack) await pushBytes(heldBack);
      heldBack = gzipBytes;
    };

    const missingChunkError = (id: string): Error =>
      new Error(chunkMissingMessage(id, manifestRelPath, store.label));

    const startRead = (index: number) => {
      if (prefetched.has(index)) return;
      const range = ranges[index]!;
      const promise = Promise.resolve().then(async () => {
        const results = await store.readPackRanges(
          range.packId,
          [{ offset: range.offset, length: range.length }],
          signal
        );
        if (results.length !== 1) {
          throw new Error(
            `Chunk integrity check failed: pack ${range.packId} range ${range.offset}+${range.length} returned ${results.length} ranges`
          );
        }
        const bytes = results[0]!;
        if (bytes.byteLength !== range.length) {
          throw new Error(
            `Chunk integrity check failed: pack ${range.packId} range ${range.offset}+${range.length} returned ${bytes.byteLength} bytes (expected ${range.length})`
          );
        }
        return bytes;
      });
      // Mark handled: a later prefetch failure must not become an unhandled
      // rejection if an earlier range fails first and the loop exits.
      promise.catch(() => {});
      prefetched.set(index, promise);
    };

    try {
      for (let index = 0; index < ranges.length; index += 1) {
        throwIfStopped();
        const prefetchEnd = Math.min(ranges.length, index + concurrency);
        for (let next = index; next < prefetchEnd; next += 1) startRead(next);
        const range = ranges[index]!;
        const promise = prefetched.get(index)!;
        let bytes: Uint8Array;
        try {
          bytes = await promise;
        } catch (error) {
          throwIfStopped();
          if (error instanceof ChunkMissingError || isChunkMissingError(error)) {
            throw missingChunkError(range.blobs[0]!.id);
          }
          throw error;
        }
        prefetched.delete(index);
        for (const blob of range.blobs) {
          const slice = bytes.subarray(
            blob.offsetInRange,
            blob.offsetInRange + blob.length
          );
          if (slice.byteLength !== blob.length) {
            throw new Error(
              `Chunk integrity check failed: pack ${range.packId} returned a short slice for chunk ${blob.id} (expected ${blob.length} bytes, got ${slice.byteLength})`
            );
          }
          await processChunk(blob.id, slice);
        }
      }

      const actualContentSha256 = contentHash.digest('hex');
      if (totalRawBytes !== expectedRawSize) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: expected raw size ${expectedRawSize}, got ${totalRawBytes}`
        );
      }
      if (actualContentSha256 !== expectedContentSha256) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: content sha256 mismatch (expected ${expectedContentSha256}, got ${actualContentSha256})`
        );
      }
      if (heldBack) await pushBytes(heldBack);
      heldBack = null;
      throwIfStopped();
      detach();
      stream.push(null);
    } catch (error) {
      if (stream.destroyed) return;
      // An abort keeps its reason (the caller's AbortError / cancellation).
      const cause =
        ctx.signal?.aborted && ctx.signal.reason !== undefined
          ? ctx.signal.reason
          : error;
      stream.destroy(ctx.mapError ? ctx.mapError(cause) : toError(cause));
    }
  };

  return stream;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function materializeChunkedArtifact(
  options: MaterializeChunkedArtifactOptions
): Promise<MaterializeChunkedArtifactResult> {
  const plan = await planChunkedArtifact(options);
  const outputPath = await writeChunkedArtifactPlan(plan, options.outputDir, options.signal);

  let localPath = outputPath;
  const reencryptRecipients = options.reencryptRecipients;
  if (plan.encrypted && reencryptRecipients && reencryptRecipients.length > 0) {
    const encryptedFile = await encryptLocalFile(
      outputPath,
      reencryptRecipients,
      `${outputPath}.age`,
      { signal: options.signal }
    );
    localPath = encryptedFile.outPath;
  }

  return { localPath, archiveName: plan.archiveName, manifest: plan.manifest };
}

/**
 * Write one pass of `plan` to `<outputDir>/<archive>` (0600). The partial file
 * is removed on any failure.
 */
export async function writeChunkedArtifactPlan(
  plan: Pick<ChunkedArtifactPlan, 'archiveName' | 'open'>,
  outputDir: string,
  signal?: AbortSignal,
  mapError?: (error: unknown) => Error
): Promise<string> {
  signal?.throwIfAborted();
  await fs.mkdir(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, plan.archiveName);
  let materialized = false;
  try {
    const output = createWriteStream(outputPath, { mode: 0o600 });
    await pipeline(plan.open({ signal, mapError }), output);
    await fs.chmod(outputPath, 0o600).catch(() => {});
    materialized = true;
  } finally {
    if (!materialized) await fs.rm(outputPath, { force: true }).catch(() => {});
  }
  return outputPath;
}
