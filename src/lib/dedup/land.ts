/**
 * Land a `.gz` artifact into a chunk store: an existing file, a live gzip byte
 * stream (`input.kind = 'stream'`, e.g. a dump piped straight from its
 * producer so no full archive is staged on disk), or tar members.
 *
 * The gzip stream is decompressed, split into FastCDC chunks, and each chunk is
 * stored once as an independent gzip member (optionally age-encrypted). New
 * chunks are grouped into ~16 MiB pack files: each pack is written to a private
 * temp file with a running sha256, then uploaded (along with its index, and only
 * after the pack completes) before the manifest is written. Any failure or
 * cancellation leaves no manifest; an uploaded pack without its index is an
 * orphan swept by GC later.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { Transform, type Readable, type TransformCallback } from 'stream';
import { createGunzip, gzip } from 'zlib';
import { assertAgeRecipient } from '@/lib/crypto/age';
import { createBandwidthGate } from './bandwidth';
import { CHUNKER_TAR_MEMBER_V1, CHUNKER_V1, chunkStream } from './chunker';
import { keyedChunkId } from './chunk-id';
import { ChunkTable, NO_VALUE, Uint32List, createParseGarbageHint } from './chunk-table';
import { mapWithConcurrency } from './concurrency';
import {
  CHUNK_MANIFEST_FORMAT,
  CHUNK_MANIFEST_VERSION,
  MAX_MANIFEST_CHUNKS,
  MAX_STORED_CHUNK_BYTES,
  assertSafeArchiveName,
  assertSafeManifestRelPath,
  chunkManifestName,
  chunkStoreRelPathForManifest,
  serializeChunkManifestFromIds,
  serializeSealedChunkMetadata,
  type ChunkManifest,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  PACK_TARGET_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
} from './pack-index';
import {
  buildPackIndex,
  createPackBuilder,
  shouldSealPack,
  type PackBuilder,
  type SealedPack,
} from './pack-builder';
import { readIndexDecoded } from './index-cache';
import { storeRawSizesCacheBestEffort } from './raw-sizes';
import type { ChunkStore } from './store';

const INDEX_READ_CONCURRENCY = 8;
const MAX_UPLOADING_PACKS = 2;

export type LandChunkedArtifactEncryption = {
  /** Age recipients (active + recovery) used for chunks, indexes and sealed metadata. */
  recipients: string[];
  /** 32-byte key from deriveChunkKey(activeIdentity, configId, recipients) for HMAC ids. */
  chunkKey: Buffer;
};

/** Fail before writing a manifest that restore would refuse to read. */
export function assertArchiveChunkCount(count: number): void {
  if (count > MAX_MANIFEST_CHUNKS) {
    throw new Error(
      `Archive too large for deduplicated storage (>${MAX_MANIFEST_CHUNKS} chunks); disable dedup for this backup`
    );
  }
}

export type MemberChunkRef = {
  id: string;
  /** Plaintext byte length of the chunk. */
  rawSize: number;
  /** SHA-256 hex of the chunk's plaintext bytes (not the encrypted/keyed id). */
  plainSha256: string;
};

/** Bytes of the little-endian `rawSize` prefix of a packed chunk ref. */
export const PACKED_REF_SIZE_BYTES = 4;
/** Packed ref when the id IS the plaintext sha256 (unencrypted): rawSize u32 LE + id. */
export const PACKED_REF_ID_BYTES = PACKED_REF_SIZE_BYTES + 32;
/** Packed ref with a keyed id (encrypted): rawSize u32 LE + id + plaintext sha256. */
export const PACKED_REF_ID_SHA256_BYTES = PACKED_REF_SIZE_BYTES + 64;
export type PackedRefBytes = typeof PACKED_REF_ID_BYTES | typeof PACKED_REF_ID_SHA256_BYTES;

/**
 * Called once per chunk of a `bytes` member, in order, right after the chunk
 * was recorded. The id/plaintext digest bytes are borrowed (valid only during
 * the call): copy them.
 */
export type MemberChunkRefSink = (
  rawSize: number,
  id: Uint8Array,
  idOffset: number,
  plainSha256: Uint8Array,
  plainOffset: number
) => void;

export type MemberItem =
  | { kind: 'reuse'; chunks: MemberChunkRef[] }
  | {
      /**
       * Reused chunks as packed refs in the context's `packedRefBytes` layout
       * (validated like `reuse`). A file may span several items.
       */
      kind: 'reusePacked';
      records: Uint8Array;
    }
  | {
      kind: 'bytes';
      data: AsyncIterable<Uint8Array>;
      /** Receives the refs of the chunks produced from this member (in order). */
      onChunks?: (chunks: MemberChunkRef[]) => void;
      /** Binary alternative to `onChunks` (no per-chunk objects). */
      onChunkRef?: MemberChunkRefSink;
    };

export type MemberProducerContext = {
  /** True when a chunk id is already at the destination or written earlier this run. */
  hasChunk: (id: string) => boolean;
  /** Same as `hasChunk` for the raw 32-byte id at `bytes[offset..]` (no hex). */
  hasChunkId: (bytes: Uint8Array, offset?: number) => boolean;
  /**
   * Layout of `reusePacked` records: 36 bytes when ids are the plaintext
   * sha256 (unencrypted), 68 when ids are keyed HMACs (encrypted).
   */
  packedRefBytes: PackedRefBytes;
  /** Aborts when the run is cancelled or landing fails. */
  signal: AbortSignal;
};

export type LandChunkedArtifactMembersInput = {
  kind: 'members';
  produce: (
    ctx: MemberProducerContext
  ) => AsyncIterable<MemberItem> | Promise<AsyncIterable<MemberItem>>;
  /** Extra log lines supplied by the producer (inserted before the stats line). */
  extraLog?: () => string | string[] | null | undefined;
};

export type LandChunkedArtifactStreamContext = {
  /** Aborts when the run is cancelled or landing fails: stop the producer. */
  signal: AbortSignal;
};

/**
 * Live gzip byte stream (same chunker and manifest as a `.gz` file). `open` is
 * called once, after the destination indexes were read, so the producer only
 * starts when landing can consume it. The stream must END only after the
 * producer fully succeeded and ERROR otherwise: an error before the end means
 * no manifest is written.
 */
export type LandChunkedArtifactStreamInput = {
  kind: 'stream';
  open: (ctx: LandChunkedArtifactStreamContext) => Readable | Promise<Readable>;
};

type LandChunkedArtifactSharedOptions = {
  archiveName: string;
  store: ChunkStore;
  manifestRelPath: string;
  encryption: LandChunkedArtifactEncryption | null;
  /** Identities used to decrypt existing `.idx.age` indexes when encrypted. */
  identities?: string[];
  /** Alias of `identities` (kept for callers that name it explicitly). */
  decryptIdentities?: string[];
  bandwidthLimitKbps?: number | null;
  signal?: AbortSignal;
  concurrency?: number;
  /** Force seal at this many bytes (default PACK_TARGET_BYTES). */
  packTargetBytes?: number;
};

export type LandChunkedArtifactOptions = LandChunkedArtifactSharedOptions &
  (
    | { localFilePath: string; input?: undefined }
    | {
        localFilePath?: undefined;
        input: LandChunkedArtifactMembersInput | LandChunkedArtifactStreamInput;
      }
  );

export type LandChunkedArtifactStats = {
  chunks: number;
  uniqueChunks: number;
  newChunks: number;
  reusedChunks: number;
  rawBytes: number;
  newRawBytes: number;
  newStoredBytes: number;
  packsWritten: number;
};

export type LandChunkedArtifactResult = {
  manifestRelPath: string;
  manifestBytes: Buffer;
  manifestSha256: string;
  stats: LandChunkedArtifactStats;
  log: string;
};

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('Chunk landing concurrency must be a positive integer');
    }
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Operation aborted'));
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        this.active += 1;
        resolve();
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      this.waiters.push(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    this.active -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }
}

function gzipAsync(input: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    gzip(input, { level: 6 }, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

function formatStoredBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function assertGzipMagic(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r');
  try {
    const header = Buffer.alloc(2);
    const { bytesRead } = await handle.read(header, 0, 2, 0);
    if (bytesRead < 2 || header[0] !== 0x1f || header[1] !== 0x8b) {
      throw new Error(
        `Cannot chunk artifact ${filePath}: input is not a gzip file (missing 1f 8b magic)`
      );
    }
  } finally {
    await handle.close();
  }
}

/**
 * Pass-through that fails a live stream whose first bytes are not the gzip
 * magic (or that ends before two bytes), with the same message as file mode.
 */
function createGzipMagicCheck(archiveName: string): Transform {
  const head: Buffer[] = [];
  let headBytes = 0;
  let checked = false;
  const notGzip = () =>
    new Error(
      `Cannot chunk artifact ${archiveName}: input is not a gzip stream (missing 1f 8b magic)`
    );
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      if (checked) {
        callback(null, chunk);
        return;
      }
      head.push(chunk);
      headBytes += chunk.length;
      if (headBytes < 2) {
        callback();
        return;
      }
      const joined = Buffer.concat(head);
      head.length = 0;
      checked = true;
      if (joined[0] !== 0x1f || joined[1] !== 0x8b) {
        callback(notGzip());
        return;
      }
      callback(null, joined);
    },
    flush(callback: TransformCallback) {
      callback(checked ? null : notGzip());
    },
  });
}

async function decryptAgeBytes(bytes: Uint8Array, identities: string[]): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const HEX64_RE = /^[0-9a-f]{64}$/;

/**
 * Last check before a manifest makes the run restorable: every pack it needs is
 * still listed, together with its index. Packs uploaded or chosen for reuse
 * hours ago can be gone by now (garbage collection of another run on the same
 * store, a cleanup at the destination). One listing of each folder, no reads.
 */
async function assertManifestPacksPresent(
  store: ChunkStore,
  packIds: readonly string[],
  signal: AbortSignal
): Promise<void> {
  if (packIds.length === 0) return;
  const [packs, indexes] = await Promise.all([
    store.listPacks(signal),
    store.listIndexes(signal),
  ]);
  signal.throwIfAborted();
  const present = new Set(packs.map((pack) => pack.name));
  const indexed = new Set(indexes.map((info) => packIdFromIndexName(info.name)));
  const missing = packIds.filter((id) => !present.has(id) || !indexed.has(id));
  if (missing.length === 0) return;
  throw new Error(
    `${missing.length} of ${packIds.length} pack(s) this backup needs disappeared from ${store.label} while it was running ` +
      `(first: ${missing[0]}.pack). The backup would not be restorable, so it was not completed. ` +
      `Run it again; if this repeats, check that nothing else deletes files under .lazybackup-chunks.`
  );
}

// Chunk table columns used by landing (one entry per chunk id known this run).
/** Sorted position of the index holding the smallest pack id with this chunk, or NO_VALUE. */
const COL_EXISTING = 0;
/** 1-based ordinal (in `newPackIds`) of the pack this run wrote the chunk into, or 0. */
const COL_NEW_PACK = 1;
/** Flags (Uint8 column 0). */
const FLAG_SEEN = 1;
const FLAG_NEW = 2;

export async function landChunkedArtifact(
  options: LandChunkedArtifactOptions
): Promise<LandChunkedArtifactResult> {
  const { archiveName, store, manifestRelPath, input } = options;
  const localFilePath = options.localFilePath;
  if (input !== undefined && input.kind !== 'members' && input.kind !== 'stream') {
    throw new Error(`Unsupported land input kind: ${String((input as { kind?: unknown }).kind)}`);
  }
  if ((input !== undefined) === Boolean(localFilePath)) {
    throw new Error('landChunkedArtifact requires exactly one of localFilePath or input');
  }
  const memberMode = input?.kind === 'members';
  const streamInput = input?.kind === 'stream' ? input : null;
  const chunkerParams = memberMode ? CHUNKER_TAR_MEMBER_V1 : CHUNKER_V1;
  const encrypted = options.encryption !== null && options.encryption !== undefined;
  const decryptIdentities = options.identities ?? options.decryptIdentities;
  const concurrency = options.concurrency ?? 4;
  const packTargetBytes = options.packTargetBytes ?? PACK_TARGET_BYTES;
  if (!Number.isInteger(packTargetBytes) || packTargetBytes < 1) {
    throw new Error('packTargetBytes must be a positive integer');
  }
  const maxPackTarget = MAX_PACK_BYTES - MAX_STORED_CHUNK_BYTES;
  if (packTargetBytes > maxPackTarget) {
    throw new Error(`packTargetBytes must be at most ${maxPackTarget}`);
  }
  options.signal?.throwIfAborted();

  assertSafeArchiveName(archiveName);
  assertSafeManifestRelPath(manifestRelPath);
  if (manifestRelPath.split('/').pop() !== chunkManifestName(archiveName)) {
    throw new Error(
      `Manifest path ${manifestRelPath} must end with ${chunkManifestName(archiveName)}`
    );
  }
  if (encrypted) {
    const encryption = options.encryption!;
    if (!encryption.chunkKey || encryption.chunkKey.byteLength === 0) {
      throw new Error('Encrypted chunk landing requires a non-empty chunkKey');
    }
    if (!Array.isArray(encryption.recipients) || encryption.recipients.length === 0) {
      throw new Error('Encrypted chunk landing requires at least one age recipient');
    }
    for (const recipient of encryption.recipients) assertAgeRecipient(recipient);
  }

  if (localFilePath) {
    await assertGzipMagic(localFilePath);
  }
  options.signal?.throwIfAborted();

  // Resolve existing chunks from the pack indexes of the run's mode (plain for
  // plain runs, age-encrypted for encrypted runs). A bad index is ignored with
  // a log line so its chunks are simply re-uploaded, never referenced.
  // Each worker folds its index into the compact table right after parsing and
  // keeps nothing else; a chunk in several packs keeps the smallest pack id.
  const table = new ChunkTable({ u32Columns: [NO_VALUE, 0], u8Columns: 1 });
  const packList = await store.listPacks(options.signal);
  const indexList = await store.listIndexes(options.signal);
  options.signal?.throwIfAborted();
  const packById = new Map(packList.map((pack) => [pack.name, pack]));
  const relevantIndexes = indexList
    .filter((info) => isSafeIndexName(info.name) && isEncryptedIndexName(info.name) === encrypted)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const indexPackIds = relevantIndexes.map((info) => packIdFromIndexName(info.name)!);
  const garbageHint = createParseGarbageHint();
  const indexScan = await mapWithConcurrency(
    relevantIndexes,
    INDEX_READ_CONCURRENCY,
    async (info, position): Promise<{ warning: string } | null> => {
      options.signal?.throwIfAborted();
      const name = info.name;
      const packId = packIdFromIndexName(name)!;
      const ignore = (detail: string) => ({
        warning: `Ignoring chunk index ${name} in ${store.label}: ${detail}`,
      });
      const pack = packById.get(packId);
      if (!pack) {
        return ignore(`pack ${packId}.pack is missing`);
      }
      try {
        // A cached copy that fails any check is dropped and re-read once.
        const index = await readIndexDecoded(
          store,
          name,
          async (raw) => {
            let bytes: Uint8Array = raw;
            if (encrypted) {
              if (!decryptIdentities || decryptIdentities.length === 0) {
                throw new Error('age identities are required to decrypt the index');
              }
              bytes = await decryptAgeBytes(bytes, decryptIdentities);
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
        // Synchronous: concurrent workers never interleave inside this loop.
        for (const entry of index.chunks) {
          const slot = table.insertHex(entry[0]);
          if (table.inserted) {
            table.setU32(COL_EXISTING, slot, position);
            continue;
          }
          const previous = table.getU32(COL_EXISTING, slot);
          if (previous === NO_VALUE || packId < indexPackIds[previous]!) {
            table.setU32(COL_EXISTING, slot, position);
          }
        }
        return null;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return ignore(describeError(error));
      }
    }
  );
  const warnings: string[] = [];
  for (const scanned of indexScan) {
    if (scanned) warnings.push(scanned.warning);
  }
  /** True when the chunk is at the destination or was written earlier this run. */
  const isKnownEntry = (slot: number): boolean =>
    table.getU32(COL_EXISTING, slot) !== NO_VALUE ||
    (table.getU8(0, slot) & FLAG_NEW) !== 0;
  const hasChunkHex = (id: string): boolean => {
    const slot = table.findHex(id);
    return slot >= 0 && isKnownEntry(slot);
  };
  const hasChunkId = (bytes: Uint8Array, offset = 0): boolean => {
    const slot = table.find(bytes, offset);
    return slot >= 0 && isKnownEntry(slot);
  };
  const packedRefBytes: PackedRefBytes = encrypted
    ? PACKED_REF_ID_SHA256_BYTES
    : PACKED_REF_ID_BYTES;

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new Error('Operation aborted')
    );
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const signal = controller.signal;

  const semaphore = new Semaphore(concurrency);
  const packUploadSemaphore = new Semaphore(MAX_UPLOADING_PACKS);
  const gate = createBandwidthGate(options.bandwidthLimitKbps);
  const uploadTasks = new Set<Promise<void>>();
  let appendChain: Promise<void> = Promise.resolve();
  let uploadError: unknown = null;
  let stagingDir: string | null = null;
  let packCounter = 0;
  const packState: { current: PackBuilder | null } = { current: null };
  const newPackIds: string[] = [];

  /** Table entry of every chunk of the archive, in manifest order. */
  const chunkEntries = new Uint32List();
  /** Plaintext byte length of each manifest chunk, in manifest order (local cache only). */
  const rawSizes = new Uint32List();
  let uniqueChunks = 0;
  const markSeen = (slot: number): void => {
    const flags = table.getU8(0, slot);
    if ((flags & FLAG_SEEN) === 0) {
      table.setU8(0, slot, flags | FLAG_SEEN);
      uniqueChunks += 1;
    }
  };
  const contentHash = createHash('sha256');
  let rawBytes = 0;
  let newChunks = 0;
  let newRawBytes = 0;
  let newStoredBytes = 0;
  let packsWritten = 0;

  const fail = (error: unknown): void => {
    if (!uploadError) {
      uploadError = error;
      controller.abort(error instanceof Error ? error : new Error(String(error)));
    }
  };

  const ensureStagingDir = async (): Promise<string> => {
    if (!stagingDir) {
      const dir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-dedup-land-'));
      await fs.chmod(dir, 0o700);
      stagingDir = dir;
    }
    return stagingDir;
  };

  const openPack = async (): Promise<PackBuilder> => {
    const dir = await ensureStagingDir();
    const fileName = `pack-${packCounter}.tmp`;
    packCounter += 1;
    return createPackBuilder(dir, fileName);
  };

  const waitForUploads = async (): Promise<void> => {
    while (uploadTasks.size > 0) {
      await Promise.all([...uploadTasks]);
    }
  };

  const schedulePackUpload = (sealed: SealedPack): void => {
    let task: Promise<void>;
    task = (async () => {
      let acquired = false;
      try {
        await packUploadSemaphore.acquire(signal);
        acquired = true;
        signal.throwIfAborted();
        if (uploadError) throw uploadError;
        if (gate) await gate.wait(sealed.packSize, signal);
        signal.throwIfAborted();
        // Pack first, then its index: an index never points at a pack that is
        // not fully uploaded; a crash in between leaves an orphan pack for GC.
        await store.putPack(sealed.packId, sealed.filePath, signal);
        signal.throwIfAborted();

        const builtIndex = await buildPackIndex(
          sealed,
          encrypted,
          encrypted ? options.encryption!.recipients : []
        );
        signal.throwIfAborted();
        await store.putIndex(builtIndex.name, builtIndex.bytes, signal);
        packsWritten += 1;
        newStoredBytes += sealed.packSize;
      } catch (error) {
        if (!uploadError) fail(error);
      } finally {
        if (acquired) packUploadSemaphore.release();
        await fs.rm(sealed.filePath, { force: true }).catch(() => {});
      }
    })();
    uploadTasks.add(task);
    void task.finally(() => {
      uploadTasks.delete(task);
    });
  };

  const prepareChunk = async (chunk: Buffer): Promise<Uint8Array> => {
    signal.throwIfAborted();
    const gzipped = await gzipAsync(chunk);
    let stored: Uint8Array = gzipped;
    if (encrypted) {
      const encrypter = new age.Encrypter();
      for (const recipient of options.encryption!.recipients) {
        encrypter.addRecipient(recipient);
      }
      stored = await encrypter.encrypt(gzipped);
    }
    signal.throwIfAborted();
    return stored;
  };

  const waitForUploadSlot = async (): Promise<void> => {
    while (uploadTasks.size >= MAX_UPLOADING_PACKS) {
      signal.throwIfAborted();
      if (uploadError) throw uploadError;
      let onAbort: (() => void) | null = null;
      try {
        await Promise.race([
          ...uploadTasks,
          new Promise<never>((_, reject) => {
            onAbort = () =>
              reject(
                signal.reason instanceof Error
                  ? signal.reason
                  : new Error('Operation aborted')
              );
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    }
  };

  const sealAndSchedulePack = async (builder: PackBuilder): Promise<void> => {
    const sealed = await builder.seal();
    newPackIds.push(sealed.packId);
    const ordinal = newPackIds.length;
    for (const [id] of sealed.entries) {
      const slot = table.findHex(id);
      if (slot < 0) throw new Error(`Internal error: chunk ${id} is not tracked`);
      table.setU32(COL_NEW_PACK, slot, ordinal);
    }
    schedulePackUpload(sealed);
  };

  const appendAndMaybeSeal = async (id: string, stored: Uint8Array): Promise<void> => {
    signal.throwIfAborted();
    if (uploadError) throw uploadError;
    if (!packState.current) {
      await waitForUploadSlot();
      if (uploadError) throw uploadError;
      signal.throwIfAborted();
      packState.current = await openPack();
    }
    const builder = packState.current;
    await builder.append(id, stored);
    if (shouldSealPack(builder, packTargetBytes)) {
      packState.current = null;
      await sealAndSchedulePack(builder);
    }
  };

  const validateMemberChunkRef = (ref: MemberChunkRef): void => {
    if (!ref || typeof ref !== 'object') {
      throw new Error('Invalid reused chunk reference');
    }
    if (typeof ref.id !== 'string' || !HEX64_RE.test(ref.id)) {
      throw new Error(`Invalid reused chunk id: ${JSON.stringify(ref.id)}`);
    }
    if (
      !Number.isInteger(ref.rawSize) ||
      ref.rawSize < 1 ||
      ref.rawSize > chunkerParams.max
    ) {
      throw new Error(`Invalid reused chunk size for ${ref.id}: ${ref.rawSize}`);
    }
    if (typeof ref.plainSha256 !== 'string' || !HEX64_RE.test(ref.plainSha256)) {
      throw new Error(`Invalid reused chunk sha256 for ${ref.id}`);
    }
  };

  const validatePackedRecords = (records: Uint8Array): void => {
    if (!(records instanceof Uint8Array) || records.byteLength % packedRefBytes !== 0) {
      throw new Error(
        `Invalid reused chunk records: length must be a multiple of ${packedRefBytes} bytes`
      );
    }
  };

  /** Chunk one independent unit (member bytes for tar-member mode) and record it. */
  const consumeChunk = async (
    chunk: Buffer,
    onChunkRef?: MemberChunkRefSink,
    wantRef = true
  ): Promise<MemberChunkRef | null> => {
    signal.throwIfAborted();
    if (uploadError) throw uploadError;

    let plainSha256 = '';
    let digest: Buffer | null = null;
    if (memberMode || !encrypted) {
      digest = createHash('sha256').update(chunk).digest();
      plainSha256 = digest.toString('hex');
    }
    if (memberMode) {
      // tar-member-fastcdc-v1 folds each chunk's 32-byte plaintext digest.
      contentHash.update(digest!);
    } else {
      contentHash.update(chunk);
    }
    rawBytes += chunk.length;
    const id = encrypted
      ? keyedChunkId(options.encryption!.chunkKey, chunk)
      : plainSha256;
    const slot = table.insertHex(id);
    chunkEntries.push(slot);
    rawSizes.push(chunk.length);
    assertArchiveChunkCount(chunkEntries.length);
    markSeen(slot);
    if (onChunkRef) {
      const key = table.keyLocation(slot);
      // Unencrypted ids are the plaintext sha256; keyed ids carry it separately.
      if (encrypted) onChunkRef(chunk.length, key.bytes, key.offset, digest!, 0);
      else onChunkRef(chunk.length, key.bytes, key.offset, key.bytes, key.offset);
    }

    if (!isKnownEntry(slot)) {
      table.setU8(0, slot, table.getU8(0, slot) | FLAG_NEW);
      newChunks += 1;
      newRawBytes += chunk.length;

      await semaphore.acquire(signal);
      if (uploadError) {
        semaphore.release();
        throw uploadError;
      }
      const prepared = prepareChunk(chunk);
      // Mark handled: a later failure can exit before the append chain awaits it.
      void prepared.catch(() => {});
      appendChain = appendChain.then(async () => {
        try {
          const stored = await prepared;
          if (uploadError) throw uploadError;
          signal.throwIfAborted();
          await appendAndMaybeSeal(id, stored);
        } catch (error) {
          if (!uploadError) fail(error);
        } finally {
          semaphore.release();
        }
      });
    }
    return wantRef ? { id, rawSize: chunk.length, plainSha256 } : null;
  };

  let source: Readable | null = null;
  let gunzip: ReturnType<typeof createGunzip> | null = null;
  let magicCheck: Transform | null = null;
  let onStreamAbort: (() => void) | null = null;

  try {
    let members: AsyncIterable<MemberItem> | null = null;
    if (input?.kind === 'members') {
      members = await input.produce({
        hasChunk: hasChunkHex,
        hasChunkId,
        packedRefBytes,
        signal,
      });
    } else if (streamInput) {
      signal.throwIfAborted();
      const opened = await streamInput.open({ signal });
      source = opened;
      gunzip = createGunzip();
      magicCheck = createGzipMagicCheck(archiveName);
      const unzip = gunzip;
      const magic = magicCheck;
      opened.on('error', (error) => {
        magic.destroy(error);
      });
      magic.on('error', (error) => {
        unzip.destroy(error);
      });
      unzip.on('error', () => {
        opened.destroy();
      });
      // A producer that ignores the signal must still not hang the landing.
      onStreamAbort = () => {
        const reason =
          signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
        opened.destroy(reason);
      };
      if (signal.aborted) onStreamAbort();
      else signal.addEventListener('abort', onStreamAbort, { once: true });
      opened.pipe(magic).pipe(unzip);
    } else {
      const readStream = createReadStream(localFilePath!);
      source = readStream;
      gunzip = createGunzip();
      const unzip = gunzip;
      readStream.on('error', (error) => {
        unzip.destroy(error);
      });
      unzip.on('error', () => {
        readStream.destroy();
      });
      readStream.pipe(unzip);
    }

    if (members) {
      for await (const item of members) {
        signal.throwIfAborted();
        if (uploadError) throw uploadError;
        if (item.kind === 'reuse') {
          for (const ref of item.chunks) {
            signal.throwIfAborted();
            if (uploadError) throw uploadError;
            validateMemberChunkRef(ref);
            const slot = table.findHex(ref.id);
            if (slot < 0 || !isKnownEntry(slot)) {
              throw new Error(
                `Reused chunk ${ref.id} is not present in the destination`
              );
            }
            contentHash.update(Buffer.from(ref.plainSha256, 'hex'));
            rawBytes += ref.rawSize;
            chunkEntries.push(slot);
            rawSizes.push(ref.rawSize);
            assertArchiveChunkCount(chunkEntries.length);
            markSeen(slot);
          }
        } else if (item.kind === 'reusePacked') {
          const records = item.records;
          validatePackedRecords(records);
          const plainOffset =
            packedRefBytes === PACKED_REF_ID_BYTES ? PACKED_REF_SIZE_BYTES : PACKED_REF_SIZE_BYTES + 32;
          const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
          for (let offset = 0; offset < records.byteLength; offset += packedRefBytes) {
            signal.throwIfAborted();
            if (uploadError) throw uploadError;
            const rawSize = view.getUint32(offset, true);
            if (rawSize < 1 || rawSize > chunkerParams.max) {
              throw new Error(
                `Invalid reused chunk size for ${Buffer.from(records.subarray(offset + 4, offset + 36)).toString('hex')}: ${rawSize}`
              );
            }
            const slot = table.find(records, offset + PACKED_REF_SIZE_BYTES);
            if (slot < 0 || !isKnownEntry(slot)) {
              throw new Error(
                `Reused chunk ${Buffer.from(records.subarray(offset + 4, offset + 36)).toString('hex')} is not present in the destination`
              );
            }
            contentHash.update(records.subarray(offset + plainOffset, offset + plainOffset + 32));
            rawBytes += rawSize;
            chunkEntries.push(slot);
            rawSizes.push(rawSize);
            assertArchiveChunkCount(chunkEntries.length);
            markSeen(slot);
          }
        } else if (item.kind === 'bytes') {
          const sink = item.onChunkRef;
          const refs: MemberChunkRef[] | null = item.onChunks ? [] : null;
          for await (const chunk of chunkStream(item.data, CHUNKER_TAR_MEMBER_V1)) {
            const ref = await consumeChunk(chunk, sink, refs !== null);
            if (refs && ref) refs.push(ref);
          }
          if (refs) item.onChunks?.(refs);
        } else {
          throw new Error(
            `Unsupported member item kind: ${String((item as { kind?: unknown }).kind)}`
          );
        }
      }
    } else {
      for await (const chunk of chunkStream(gunzip!, CHUNKER_V1)) {
        await consumeChunk(chunk);
      }
    }

    await appendChain;
    if (uploadError) throw uploadError;
    signal.throwIfAborted();

    if (packState.current) {
      const builder = packState.current;
      packState.current = null;
      if (builder.entryCount > 0) {
        await sealAndSchedulePack(builder);
      } else {
        await builder.abort();
      }
    }

    await waitForUploads();
    if (uploadError) throw uploadError;
    signal.throwIfAborted();

    // `packs` hint: the pack holding each chunk (this run's pack first, else
    // the smallest existing pack id), sorted and unique.
    const usedNewPacks = new Uint8Array(newPackIds.length + 1);
    const usedExisting = new Uint8Array(indexPackIds.length);
    for (let i = 0; i < chunkEntries.length; i += 1) {
      const slot = chunkEntries.get(i);
      const newPack = table.getU32(COL_NEW_PACK, slot);
      if (newPack !== 0) {
        usedNewPacks[newPack] = 1;
        continue;
      }
      const existing = table.getU32(COL_EXISTING, slot);
      if (existing === NO_VALUE) {
        throw new Error(
          `Internal error: chunk ${table.keyHex(slot)} has no recorded pack location`
        );
      }
      usedExisting[existing] = 1;
    }
    const manifestPackSet = new Set<string>();
    for (let ordinal = 1; ordinal < usedNewPacks.length; ordinal += 1) {
      if (usedNewPacks[ordinal]) manifestPackSet.add(newPackIds[ordinal - 1]!);
    }
    for (let position = 0; position < usedExisting.length; position += 1) {
      if (usedExisting[position]) manifestPackSet.add(indexPackIds[position]!);
    }
    const manifestPacks = [...manifestPackSet].sort();

    const contentSha256 = contentHash.digest('hex');
    const base = {
      format: CHUNK_MANIFEST_FORMAT as typeof CHUNK_MANIFEST_FORMAT,
      version: CHUNK_MANIFEST_VERSION,
      createdAt: new Date().toISOString(),
      archive: archiveName,
      encoding: 'gzip-members' as const,
      encryption: encrypted ? ('age' as const) : null,
      chunker: {
        algorithm: chunkerParams.algorithm,
        min: chunkerParams.min,
        avg: chunkerParams.avg,
        max: chunkerParams.max,
      },
      store: chunkStoreRelPathForManifest(manifestRelPath),
      packs: manifestPacks,
    };

    let manifest: Omit<ChunkManifest, 'chunks'>;
    if (encrypted) {
      const encrypter = new age.Encrypter();
      for (const recipient of options.encryption!.recipients) {
        encrypter.addRecipient(recipient);
      }
      const sealed = await encrypter.encrypt(
        serializeSealedChunkMetadata({ contentSha256, rawSize: rawBytes })
      );
      manifest = {
        ...base,
        sealed: Buffer.from(sealed).toString('base64'),
      };
    } else {
      manifest = {
        ...base,
        rawSize: rawBytes,
        contentSha256,
      };
    }

    const manifestBytes = serializeChunkManifestFromIds(manifest, {
      count: chunkEntries.length,
      hexAt: (index) => table.keyHex(chunkEntries.get(index)),
      writeHexAt: (index, out, offset) =>
        table.writeKeyHex(chunkEntries.get(index), out, offset),
    });
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    signal.throwIfAborted();
    await assertManifestPacksPresent(store, manifestPacks, signal);
    await store.putManifest(manifestRelPath, manifestBytes, signal);
    // Local disposable cache for random-access reads (never at the destination;
    // a cache failure must not affect the landed backup).
    if (!options.signal?.aborted) {
      await storeRawSizesCacheBestEffort(manifestSha256, rawSizes);
    }

    const stats: LandChunkedArtifactStats = {
      chunks: chunkEntries.length,
      uniqueChunks,
      newChunks,
      reusedChunks: uniqueChunks - newChunks,
      rawBytes,
      newRawBytes,
      newStoredBytes,
      packsWritten,
    };
    const extraLogRaw = input?.kind === 'members' ? input.extraLog?.() : null;
    const extraLogLines =
      extraLogRaw == null
        ? []
        : Array.isArray(extraLogRaw)
          ? extraLogRaw.filter((line): line is string => Boolean(line))
          : extraLogRaw
            ? [extraLogRaw]
            : [];
    const log = [
      ...warnings,
      ...extraLogLines,
      `Deduplicated storage: ${stats.chunks} chunks, ${stats.newChunks} new (${formatStoredBytes(stats.newStoredBytes)} stored), ${stats.reusedChunks} reused`,
      `Chunk manifest: ${manifestRelPath} (${manifestBytes.byteLength} bytes)`,
    ].join('\n');

    return {
      manifestRelPath,
      manifestBytes,
      manifestSha256,
      stats,
      log,
    };
  } catch (error) {
    controller.abort(error instanceof Error ? error : new Error(String(error)));
    source?.destroy();
    magicCheck?.destroy();
    gunzip?.destroy();
    await appendChain.catch(() => {});
    await waitForUploads();
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    if (onStreamAbort) signal.removeEventListener('abort', onStreamAbort);
    source?.destroy();
    magicCheck?.destroy();
    gunzip?.destroy();
    if (packState.current) {
      const builder = packState.current;
      packState.current = null;
      await builder.abort().catch(() => {});
    }
    if (stagingDir) {
      const dir = stagingDir;
      stagingDir = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
