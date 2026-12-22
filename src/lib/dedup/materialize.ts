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
import { ChunkTable, NO_VALUE, createParseGarbageHint } from './chunk-table';
import { mapWithConcurrency } from './concurrency';
import {
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeManifestRelPath,
  parseChunkManifest,
  parseSealedChunkMetadata,
  summarizeChunkManifest,
  type ChunkManifest,
  type ChunkManifestSummary,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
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
  /**
   * Partial plan: only these manifest chunk positions are resolved/validated
   * and can be read through `createRawRangeReader` (used for selective reads
   * from Bro Space peers so only the packs holding them are recalled). `open()`
   * is refused on a partial plan.
   */
  neededChunkIndices?: readonly number[];
};

export type OpenChunkedArtifactOptions = {
  signal?: AbortSignal;
  /** Map an error before it is used to destroy the stream (e.g. restore errors). */
  mapError?: (error: unknown) => Error;
  /** Called for each manifest chunk (in order) with its verified plaintext bytes. */
  onChunk?: (position: number, rawBytes: Buffer) => void;
};

/** Random-access reader over the uncompressed artifact bytes. */
export type RawRangeReader = {
  /** Plaintext (uncompressed) artifact size. */
  readonly size: number;
  /** Stream `[offset, offset + length)` of the uncompressed artifact. */
  read(
    offset: number,
    length: number,
    options?: { signal?: AbortSignal }
  ): Readable;
  /** Collect `[offset, offset + length)` into memory (small ranges only). */
  readBuffer(
    offset: number,
    length: number,
    options?: { signal?: AbortSignal }
  ): Promise<Buffer>;
};

export type RawSizesSource =
  | Uint32Array
  | readonly number[]
  | { length: number; get(index: number): number };

function rawSizeAt(source: RawSizesSource, index: number): number {
  return Array.isArray(source) || source instanceof Uint32Array
    ? (source as readonly number[])[index]!
    : (source as { get(index: number): number }).get(index);
}

export type ChunkedArtifactPlan = {
  /** The manifest without its chunk list (the plan keeps compact ids instead). */
  manifest: ChunkManifestSummary;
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
  /**
   * Random-access reader over the uncompressed tar bytes. Needs the plaintext
   * size of every manifest chunk (local raw-size cache or a sequential pass);
   * only the chunks overlapping a requested range are fetched and verified.
   */
  createRawRangeReader: (rawSizes: RawSizesSource) => RawRangeReader;
};

export type MaterializeChunkedArtifactOptions = PlanChunkedArtifactOptions & {
  outputDir: string;
  /** Encrypted manifests: also encrypt the materialized `.gz` to `<archive>.age`. */
  reencryptRecipients?: string[];
};

export type MaterializeChunkedArtifactResult = {
  localPath: string;
  archiveName: string;
  manifest: ChunkManifestSummary;
};

type UnreadableIndex = { name: string; error: string };

// Chunk table columns of a plan: one entry per unique manifest chunk id.
/** Sorted position of the first index (in name order) holding the chunk, or NO_VALUE. */
const COL_INDEX = 0;
const COL_OFFSET = 1;
const COL_LENGTH = 2;

/**
 * Compact plan: unique ids + locations in `table`, the manifest order as
 * entry numbers, and merged pack ranges as typed columns. Range `r` covers
 * manifest positions `first[r]..end[r]-1`, consecutive blobs of one pack.
 */
type PlannedChunks = {
  table: ChunkTable;
  /** Table entry of each manifest position. */
  positions: Uint32Array;
  /** Pack id of each sorted index position. */
  indexPackIds: string[];
  rangeCount: number;
  rangeIndex: Uint32Array;
  rangeOffset: Uint32Array;
  rangeLength: Uint32Array;
  rangeFirst: Uint32Array;
  rangeEnd: Uint32Array;
};

function growUint32(array: Uint32Array<ArrayBuffer>, minLength: number): Uint32Array<ArrayBuffer> {
  if (array.length >= minLength) return array;
  const next = new Uint32Array(Math.max(minLength, array.length * 2));
  next.set(array);
  return next;
}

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
 * Parse the verified manifest bytes, unseal encrypted metadata and fold the
 * chunk list into a table (unique ids, locations unresolved) plus the manifest
 * order as entry numbers. The parsed id strings die with this call.
 */
async function loadPlanManifest(
  manifestBytes: Uint8Array,
  manifestRelPath: string,
  identities: string[] | undefined
): Promise<{
  summary: ChunkManifestSummary;
  encrypted: boolean;
  expectedContentSha256: string;
  expectedRawSize: number;
  table: ChunkTable;
  positions: Uint32Array;
}> {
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

  const chunkCount = manifest.chunks.length;
  const table = new ChunkTable({
    u32Columns: [NO_VALUE, 0, 0],
    expectedEntries: chunkCount,
  });
  const positions = new Uint32Array(chunkCount);
  for (let position = 0; position < chunkCount; position += 1) {
    positions[position] = table.insertHex(manifest.chunks[position]!);
  }
  return {
    summary: summarizeChunkManifest(manifest),
    encrypted,
    expectedContentSha256,
    expectedRawSize,
    table,
    positions,
  };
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

  // The manifest's hex ids are folded into a compact table inside the helper
  // and dropped: the plan never keeps one string per chunk.
  const {
    summary,
    encrypted,
    expectedContentSha256,
    expectedRawSize,
    table,
    positions,
  } = await loadPlanManifest(manifestBytes, manifestRelPath, identities);
  const chunkCount = positions.length;
  const partial = options.neededChunkIndices !== undefined;
  let neededMask: Uint8Array | null = null;
  if (options.neededChunkIndices) {
    neededMask = new Uint8Array(chunkCount);
    for (const index of options.neededChunkIndices) {
      if (!Number.isInteger(index) || index < 0 || index >= chunkCount) {
        throw new Error(
          `Invalid needed chunk index ${String(index)} for ${manifestRelPath} (${chunkCount} chunks)`
        );
      }
      neededMask[index] = 1;
    }
  }
  const isNeeded = (position: number): boolean =>
    neededMask === null || neededMask[position] === 1;
  let neededEntries: Set<number> | null = null;
  if (neededMask) {
    neededEntries = new Set<number>();
    for (let position = 0; position < chunkCount; position += 1) {
      if (neededMask[position] === 1) neededEntries.add(positions[position]!);
    }
  }
  const garbageHint = createParseGarbageHint();
  garbageHint(manifestBytes.byteLength);

  // Resolve chunk ids to pack ranges through the indexes of this manifest's
  // mode. Unreadable indexes are tolerated unless an id ends up unresolved.
  // Index workers fill locations right after parsing and keep nothing else.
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
  const indexPackIds = relevantIndexes.map((info) => packIdFromIndexName(info.name)!);

  const outcomes = await mapWithConcurrency(
    relevantIndexes,
    INDEX_READ_CONCURRENCY,
    async (info, position): Promise<UnreadableIndex | null> => {
      options.signal?.throwIfAborted();
      const name = info.name;
      const packId = indexPackIds[position]!;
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
        garbageHint(info.size);
        // First index in name order wins, whatever order the workers finish in.
        for (const [id, offset, length] of index.chunks) {
          const entry = table.findHex(id);
          if (entry < 0) continue;
          if (neededEntries) {
            if (!neededEntries.has(entry)) continue;
          }
          const current = table.getU32(COL_INDEX, entry);
          if (current !== NO_VALUE && current < position) continue;
          table.setU32(COL_INDEX, entry, position);
          table.setU32(COL_OFFSET, entry, offset);
          table.setU32(COL_LENGTH, entry, length);
        }
        return null;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return { name, error: describeError(error) };
      }
    }
  );
  const unreadable: UnreadableIndex[] = outcomes.filter(
    (outcome): outcome is UnreadableIndex => outcome !== null
  );

  for (let position = 0; position < chunkCount; position += 1) {
    if (!isNeeded(position)) continue;
    const entry = positions[position]!;
    if (table.getU32(COL_INDEX, entry) !== NO_VALUE) continue;
    let message = chunkMissingMessage(table.keyHex(entry), manifestRelPath, store.label);
    if (unreadable.length > 0) {
      const details = unreadable
        .slice(0, 3)
        .map((item) => `${item.name}: ${item.error}`)
        .join('; ');
      const suffix =
        unreadable.length > 3 ? `; … (${unreadable.length - 3} more)` : '';
      message += ` (${unreadable.length} unreadable chunk index(es): ${details}${suffix})`;
    }
    throw new Error(message);
  }

  let rangeIndex = new Uint32Array(Math.min(chunkCount, 1024));
  let rangeOffset = new Uint32Array(rangeIndex.length);
  let rangeLength = new Uint32Array(rangeIndex.length);
  let rangeFirst = new Uint32Array(rangeIndex.length);
  let rangeEnd = new Uint32Array(rangeIndex.length);
  let rangeCount = 0;
  let storedBytes = 0;
  for (let position = 0; position < chunkCount; position += 1) {
    if (!isNeeded(position)) continue;
    const entry = positions[position]!;
    const index = table.getU32(COL_INDEX, entry);
    const offset = table.getU32(COL_OFFSET, entry);
    const length = table.getU32(COL_LENGTH, entry);
    storedBytes += length;
    const last = rangeCount - 1;
    if (
      last >= 0 &&
      rangeIndex[last] === index &&
      offset === rangeOffset[last]! + rangeLength[last]! &&
      rangeLength[last]! + length <= MAX_READ_RANGE_BYTES
    ) {
      rangeLength[last] = rangeLength[last]! + length;
      rangeEnd[last] = position + 1;
      continue;
    }
    if (rangeCount === rangeIndex.length) {
      rangeIndex = growUint32(rangeIndex, rangeCount + 1);
      rangeOffset = growUint32(rangeOffset, rangeCount + 1);
      rangeLength = growUint32(rangeLength, rangeCount + 1);
      rangeFirst = growUint32(rangeFirst, rangeCount + 1);
      rangeEnd = growUint32(rangeEnd, rangeCount + 1);
    }
    rangeIndex[rangeCount] = index;
    rangeOffset[rangeCount] = offset;
    rangeLength[rangeCount] = length;
    rangeFirst[rangeCount] = position;
    rangeEnd[rangeCount] = position + 1;
    rangeCount += 1;
  }
  const planned: PlannedChunks = {
    table,
    positions,
    indexPackIds,
    rangeCount,
    rangeIndex: rangeIndex.subarray(0, rangeCount),
    rangeOffset: rangeOffset.subarray(0, rangeCount),
    rangeLength: rangeLength.subarray(0, rangeCount),
    rangeFirst: rangeFirst.subarray(0, rangeCount),
    rangeEnd: rangeEnd.subarray(0, rangeCount),
  };

  const concurrency = Math.max(
    1,
    Math.floor(options.concurrency ?? PREFETCH_CONCURRENCY)
  );

  const open = (openOptions?: OpenChunkedArtifactOptions): Readable => {
    if (partial) {
      throw new Error(
        `Chunk manifest ${manifestRelPath} was planned for partial reads only`
      );
    }
    return openPlannedStream({
      store,
      manifest: summary,
      manifestRelPath,
      planned,
      encrypted,
      identities,
      expectedRawSize,
      expectedContentSha256,
      concurrency,
      signal: openOptions?.signal,
      mapError: openOptions?.mapError,
      onChunk: openOptions?.onChunk,
    });
  };
  const chunkerMax = summary.chunker.max;
  const decodeRawChunk = async (
    position: number,
    entry: number,
    storedBytes: Uint8Array,
    expectedChunkSize: number
  ): Promise<Buffer> => {
    const id = (): string => table.keyHex(entry);
    if (storedBytes.byteLength > MAX_STORED_CHUNK_BYTES) {
      throw new Error(
        `Chunk integrity check failed: stored chunk ${id()} in ${manifestRelPath} is too large (${storedBytes.byteLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
      );
    }
    let gzipBytes: Buffer;
    if (encrypted) {
      try {
        gzipBytes = await decryptAgeBytes(storedBytes, identities!);
      } catch (error) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} could not be decrypted: ${describeError(error)}`
        );
      }
    } else {
      gzipBytes = Buffer.from(storedBytes);
    }
    let rawBytes: Buffer;
    try {
      rawBytes = gunzipSync(gzipBytes, { maxOutputLength: chunkerMax });
    } catch (error) {
      throw new Error(
        `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} is not a valid gzip member within the size limit: ${describeError(error)}`
      );
    }
    if (!encrypted) {
      const rawDigest = createHash('sha256').update(rawBytes).digest();
      if (!table.keyEqualsBytes(entry, rawDigest)) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} does not match its sha256 (${rawDigest.toString('hex')})`
        );
      }
    }
    if (rawBytes.length !== expectedChunkSize) {
      throw new Error(
        `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} (position ${position}) has raw size ${rawBytes.length}, expected ${expectedChunkSize}`
      );
    }
    return rawBytes;
  };

  const createRawRangeReader = (rawSizes: RawSizesSource): RawRangeReader => {
    if (rawSizes.length !== chunkCount) {
      throw new Error(
        `Raw-size table has ${rawSizes.length} entries, expected ${chunkCount} chunks for ${manifestRelPath}`
      );
    }
    const cumulative = new Float64Array(chunkCount + 1);
    let total = 0;
    for (let position = 0; position < chunkCount; position += 1) {
      const size = rawSizeAt(rawSizes, position);
      if (!Number.isInteger(size) || size < 1 || size > chunkerMax) {
        throw new Error(
          `Invalid raw chunk size at position ${position} of ${manifestRelPath}: ${String(size)}`
        );
      }
      total += size;
      cumulative[position + 1] = total;
    }
    if (total !== expectedRawSize) {
      throw new Error(
        `Raw-size table covers ${total} bytes, expected ${expectedRawSize} for ${manifestRelPath}`
      );
    }

    const findChunk = (offset: number): number => {
      let low = 0;
      let high = chunkCount - 1;
      while (low < high) {
        const mid = (low + high + 1) >>> 1;
        if (cumulative[mid]! <= offset) low = mid;
        else high = mid - 1;
      }
      return low;
    };

    const read = (
      offset: number,
      length: number,
      readOptions?: { signal?: AbortSignal }
    ): Readable => {
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error(`Invalid raw range offset: ${String(offset)}`);
      }
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new Error(`Invalid raw range length: ${String(length)}`);
      }
      const end = offset + length;
      if (end > total) {
        throw new Error(
          `Raw range ${offset}+${length} exceeds artifact size ${total} for ${manifestRelPath}`
        );
      }
      if (length === 0) return Readable.from([]);
      const firstPosition = findChunk(offset);
      const lastPosition = findChunk(end - 1);
      const outerSignal = readOptions?.signal;
      const controller = new AbortController();
      const onOuterAbort = () => controller.abort(outerSignal?.reason);
      if (outerSignal?.aborted) controller.abort(outerSignal.reason);
      else outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
      const signal = controller.signal;

      const generate = async function* (): AsyncGenerator<Buffer, void, void> {
        type FetchRange = {
          packId: string;
          offset: number;
          length: number;
          positions: number[];
        };
        const ranges: FetchRange[] = [];
        for (let position = firstPosition; position <= lastPosition; position += 1) {
          if (!isNeeded(position)) {
            throw new Error(
              `Chunk position ${position} of ${manifestRelPath} is not part of this partial plan`
            );
          }
          const entry = positions[position]!;
          const packIndex = table.getU32(COL_INDEX, entry);
          const offsetInPack = table.getU32(COL_OFFSET, entry);
          const blobLength = table.getU32(COL_LENGTH, entry);
          const packId = indexPackIds[packIndex]!;
          const last = ranges[ranges.length - 1];
          if (
            last &&
            last.packId === packId &&
            offsetInPack === last.offset + last.length &&
            last.length + blobLength <= MAX_READ_RANGE_BYTES
          ) {
            last.length += blobLength;
            last.positions.push(position);
            continue;
          }
          ranges.push({
            packId,
            offset: offsetInPack,
            length: blobLength,
            positions: [position],
          });
        }
        try {
          for (const range of ranges) {
            if (signal.aborted) signal.throwIfAborted();
            let bytes: Uint8Array;
            try {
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
              bytes = results[0]!;
            } catch (error) {
              if (error instanceof ChunkMissingError || isChunkMissingError(error)) {
                const firstEntry = positions[range.positions[0]!]!;
                throw new Error(
                  chunkMissingMessage(table.keyHex(firstEntry), manifestRelPath, store.label)
                );
              }
              throw error;
            }
            if (bytes.byteLength !== range.length) {
              throw new Error(
                `Chunk integrity check failed: pack ${range.packId} range ${range.offset}+${range.length} returned ${bytes.byteLength} bytes (expected ${range.length})`
              );
            }
            let cursor = 0;
            for (const position of range.positions) {
              if (signal.aborted) signal.throwIfAborted();
              const entry = positions[position]!;
              const blobLength = table.getU32(COL_LENGTH, entry);
              const slice = bytes.subarray(cursor, cursor + blobLength);
              cursor += blobLength;
              if (slice.byteLength !== blobLength) {
                throw new Error(
                  `Chunk integrity check failed: pack ${range.packId} returned a short slice for chunk ${table.keyHex(entry)} (expected ${blobLength} bytes, got ${slice.byteLength})`
                );
              }
              const raw = await decodeRawChunk(
                position,
                entry,
                slice,
                rawSizeAt(rawSizes, position)
              );
              const chunkStart = cumulative[position]!;
              const chunkEnd = cumulative[position + 1]!;
              const from = Math.max(offset, chunkStart) - chunkStart;
              const to = Math.min(end, chunkEnd) - chunkStart;
              if (to > from) yield raw.subarray(from, to);
            }
          }
        } finally {
          outerSignal?.removeEventListener('abort', onOuterAbort);
        }
      };
      const stream = Readable.from(generate());
      const destroyStream = () => {
        if (!signal.aborted) controller.abort(new Error('Raw range stream was closed'));
      };
      stream.once('close', destroyStream);
      return stream;
    };

    const readBuffer = async (
      offset: number,
      length: number,
      readOptions?: { signal?: AbortSignal }
    ): Promise<Buffer> => {
      const stream = read(offset, length, readOptions);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks, length);
    };

    return { size: total, read, readBuffer };
  };

  return {
    manifest: summary,
    archiveName: summary.archive,
    encrypted,
    rawSize: expectedRawSize,
    contentSha256: expectedContentSha256,
    storedBytes,
    emittedBytes: encrypted ? null : storedBytes,
    open,
    createRawRangeReader,
  };
}

function openPlannedStream(ctx: {
  store: ChunkStore;
  manifest: ChunkManifestSummary;
  manifestRelPath: string;
  planned: PlannedChunks;
  encrypted: boolean;
  identities?: string[];
  expectedRawSize: number;
  expectedContentSha256: string;
  concurrency: number;
  signal?: AbortSignal;
  mapError?: (error: unknown) => Error;
  onChunk?: (position: number, rawBytes: Buffer) => void;
}): Readable {
  const {
    store,
    manifest,
    manifestRelPath,
    planned,
    encrypted,
    identities,
    expectedRawSize,
    expectedContentSha256,
    concurrency,
  } = ctx;
  const { table, positions, indexPackIds } = planned;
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

    const processChunk = async (entry: number, bytes: Uint8Array): Promise<Buffer> => {
      throwIfStopped();
      // Hex only for messages: the plan keeps binary ids.
      const id = (): string => table.keyHex(entry);
      if (bytes.byteLength > MAX_STORED_CHUNK_BYTES) {
        throw new Error(
          `Chunk integrity check failed: stored chunk ${id()} in ${manifestRelPath} is too large (${bytes.byteLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
        );
      }
      let gzipBytes: Buffer;
      if (encrypted) {
        try {
          gzipBytes = await decryptAgeBytes(bytes, identities!);
        } catch (error) {
          throw new Error(
            `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} could not be decrypted: ${describeError(error)}`
          );
        }
      } else {
        gzipBytes = Buffer.from(bytes);
      }

      const remainingRaw = expectedRawSize - totalRawBytes;
      if (remainingRaw <= 0) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: chunk ${id()} exceeds expected raw size ${expectedRawSize}`
        );
      }
      const maxOutputLength = Math.min(manifest.chunker.max, remainingRaw);
      let rawBytes: Buffer;
      try {
        rawBytes = gunzipSync(gzipBytes, { maxOutputLength });
      } catch (error) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} is not a valid gzip member within the size limit: ${describeError(error)}`
        );
      }

      let rawDigest: Buffer | null = null;
      if (!encrypted || memberChunker) {
        rawDigest = createHash('sha256').update(rawBytes).digest();
      }
      if (!encrypted && !table.keyEqualsBytes(entry, rawDigest!)) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id()} in ${manifestRelPath} does not match its sha256 (${rawDigest!.toString('hex')})`
        );
      }

      const chunkLength = rawBytes.length;
      if (totalRawBytes + chunkLength > expectedRawSize) {
        throw new Error(
          `Chunked artifact integrity check failed for ${manifestRelPath}: chunk ${id()} exceeds expected raw size ${expectedRawSize}`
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
      return rawBytes;
    };

    const missingChunkError = (id: string): Error =>
      new Error(chunkMissingMessage(id, manifestRelPath, store.label));

    const startRead = (index: number) => {
      if (prefetched.has(index)) return;
      const packId = indexPackIds[planned.rangeIndex[index]!]!;
      const rangeOffset = planned.rangeOffset[index]!;
      const rangeLength = planned.rangeLength[index]!;
      const promise = Promise.resolve().then(async () => {
        const results = await store.readPackRanges(
          packId,
          [{ offset: rangeOffset, length: rangeLength }],
          signal
        );
        if (results.length !== 1) {
          throw new Error(
            `Chunk integrity check failed: pack ${packId} range ${rangeOffset}+${rangeLength} returned ${results.length} ranges`
          );
        }
        const bytes = results[0]!;
        if (bytes.byteLength !== rangeLength) {
          throw new Error(
            `Chunk integrity check failed: pack ${packId} range ${rangeOffset}+${rangeLength} returned ${bytes.byteLength} bytes (expected ${rangeLength})`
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
      const rangeCount = planned.rangeCount;
      for (let index = 0; index < rangeCount; index += 1) {
        throwIfStopped();
        const prefetchEnd = Math.min(rangeCount, index + concurrency);
        for (let next = index; next < prefetchEnd; next += 1) startRead(next);
        const packId = indexPackIds[planned.rangeIndex[index]!]!;
        const rangeOffset = planned.rangeOffset[index]!;
        const first = planned.rangeFirst[index]!;
        const end = planned.rangeEnd[index]!;
        const promise = prefetched.get(index)!;
        let bytes: Uint8Array;
        try {
          bytes = await promise;
        } catch (error) {
          throwIfStopped();
          if (error instanceof ChunkMissingError || isChunkMissingError(error)) {
            throw missingChunkError(table.keyHex(positions[first]!));
          }
          throw error;
        }
        prefetched.delete(index);
        for (let position = first; position < end; position += 1) {
          const entry = positions[position]!;
          const blobLength = table.getU32(COL_LENGTH, entry);
          const offsetInRange = table.getU32(COL_OFFSET, entry) - rangeOffset;
          const slice = bytes.subarray(offsetInRange, offsetInRange + blobLength);
          if (slice.byteLength !== blobLength) {
            throw new Error(
              `Chunk integrity check failed: pack ${packId} returned a short slice for chunk ${table.keyHex(entry)} (expected ${blobLength} bytes, got ${slice.byteLength})`
            );
          }
          const rawBytes = await processChunk(entry, slice);
          ctx.onChunk?.(position, rawBytes);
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
