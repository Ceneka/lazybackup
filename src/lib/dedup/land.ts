/**
 * Land an existing `.gz` artifact into a chunk store.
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
import type { FileHandle } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { createGunzip, gzip } from 'zlib';
import { assertAgeRecipient } from '@/lib/crypto/age';
import { createBandwidthGate } from './bandwidth';
import { CHUNKER_V1, chunkStream } from './chunker';
import { keyedChunkId, plainChunkId } from './chunk-id';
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
  serializeChunkManifest,
  serializeSealedChunkMetadata,
  type ChunkManifest,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  PACK_INDEX_FORMAT,
  PACK_INDEX_VERSION,
  PACK_TARGET_BYTES,
  indexFileName,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
  serializeChunkIndex,
  type ChunkIndex,
  type ChunkIndexEntry,
} from './pack-index';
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

export type LandChunkedArtifactOptions = {
  localFilePath: string;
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

async function decryptAgeBytes(bytes: Uint8Array, identities: string[]): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type SealedPack = {
  packId: string;
  filePath: string;
  packSize: number;
  entries: ChunkIndexEntry[];
};

class OpenPackBuilder {
  private readonly hash = createHash('sha256');
  private readonly entries: ChunkIndexEntry[] = [];
  private offset = 0;
  private closed = false;

  constructor(
    private readonly handle: FileHandle,
    readonly filePath: string
  ) {}

  get size(): number {
    return this.offset;
  }

  get entryCount(): number {
    return this.entries.length;
  }

  async append(id: string, bytes: Uint8Array): Promise<void> {
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_STORED_CHUNK_BYTES) {
      throw new Error(
        `Stored chunk ${id} is too large or empty (${bytes.byteLength} bytes; limit ${MAX_STORED_CHUNK_BYTES})`
      );
    }
    const entryOffset = this.offset;
    let written = 0;
    while (written < bytes.byteLength) {
      const { bytesWritten } = await this.handle.write(
        bytes,
        written,
        bytes.byteLength - written,
        entryOffset + written
      );
      if (!bytesWritten || bytesWritten <= 0) {
        throw new Error('Failed to write dedup pack temp file');
      }
      written += bytesWritten;
    }
    this.hash.update(bytes);
    this.entries.push([id, entryOffset, bytes.byteLength]);
    this.offset += bytes.byteLength;
  }

  async seal(): Promise<SealedPack> {
    if (this.closed) throw new Error('Dedup pack was already sealed');
    this.closed = true;
    await this.handle.close();
    const packId = this.hash.digest('hex');
    return {
      packId,
      filePath: this.filePath,
      packSize: this.offset,
      entries: this.entries.slice(),
    };
  }

  async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.handle.close().catch(() => {});
  }
}

export async function landChunkedArtifact(
  options: LandChunkedArtifactOptions
): Promise<LandChunkedArtifactResult> {
  const { localFilePath, archiveName, store, manifestRelPath } = options;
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

  await assertGzipMagic(localFilePath);
  options.signal?.throwIfAborted();

  // Resolve existing chunks from the pack indexes of the run's mode (plain for
  // plain runs, age-encrypted for encrypted runs). A bad index is ignored with
  // a log line so its chunks are simply re-uploaded, never referenced.
  const warnings: string[] = [];
  const existingIds = new Set<string>();
  const packList = await store.listPacks(options.signal);
  const indexList = await store.listIndexes(options.signal);
  options.signal?.throwIfAborted();
  const packById = new Map(packList.map((pack) => [pack.name, pack]));
  const relevantIndexes = indexList
    .filter((info) => isSafeIndexName(info.name) && isEncryptedIndexName(info.name) === encrypted)
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const indexScan = await mapWithConcurrency(
    relevantIndexes,
    INDEX_READ_CONCURRENCY,
    async (
      info
    ): Promise<{ index: ChunkIndex } | { warning: string } | null> => {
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
        let bytes: Uint8Array = await store.readIndex(name, options.signal);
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
        const index = parseChunkIndex(bytes, {
          packId,
          encryption: encrypted ? 'age' : 'none',
        });
        if (index.packSize !== pack.size) {
          return ignore(
            `packSize ${index.packSize} does not match pack size ${pack.size}`
          );
        }
        return { index };
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return ignore(describeError(error));
      }
    }
  );
  for (const scanned of indexScan) {
    if (!scanned) continue;
    if ('warning' in scanned) {
      warnings.push(scanned.warning);
      continue;
    }
    for (const [id] of scanned.index.chunks) existingIds.add(id);
  }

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
  const packState: { current: OpenPackBuilder | null } = { current: null };

  const seenNew = new Set<string>();
  const seenAll = new Set<string>();
  const chunkIds: string[] = [];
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

  const openPack = async (): Promise<OpenPackBuilder> => {
    const dir = await ensureStagingDir();
    const filePath = path.join(dir, `pack-${packCounter}.tmp`);
    packCounter += 1;
    const handle = await fs.open(filePath, 'wx', 0o600);
    await handle.chmod(0o600).catch(() => {});
    return new OpenPackBuilder(handle, filePath);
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

        const indexObject: ChunkIndex = {
          format: PACK_INDEX_FORMAT,
          version: PACK_INDEX_VERSION,
          pack: sealed.packId,
          packSize: sealed.packSize,
          encryption: encrypted ? 'age' : 'none',
          chunks: sealed.entries,
        };
        let indexBytes: Uint8Array = serializeChunkIndex(indexObject);
        if (encrypted) {
          const encrypter = new age.Encrypter();
          for (const recipient of options.encryption!.recipients) {
            encrypter.addRecipient(recipient);
          }
          indexBytes = await encrypter.encrypt(indexBytes);
        }
        signal.throwIfAborted();
        await store.putIndex(indexFileName(sealed.packId, encrypted), indexBytes, signal);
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
    if (builder.size >= packTargetBytes) {
      packState.current = null;
      const sealed = await builder.seal();
      schedulePackUpload(sealed);
    }
  };

  const source = createReadStream(localFilePath);
  const gunzip = createGunzip();
  source.on('error', (error) => {
    gunzip.destroy(error);
  });
  gunzip.on('error', () => {
    source.destroy();
  });
  source.pipe(gunzip);

  try {
    for await (const chunk of chunkStream(gunzip)) {
      signal.throwIfAborted();
      if (uploadError) throw uploadError;

      contentHash.update(chunk);
      rawBytes += chunk.length;
      const id = encrypted
        ? keyedChunkId(options.encryption!.chunkKey, chunk)
        : plainChunkId(chunk);
      chunkIds.push(id);
      assertArchiveChunkCount(chunkIds.length);
      seenAll.add(id);

      if (existingIds.has(id) || seenNew.has(id)) continue;
      seenNew.add(id);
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

    await appendChain;
    if (uploadError) throw uploadError;
    signal.throwIfAborted();

    if (packState.current) {
      const builder = packState.current;
      packState.current = null;
      if (builder.entryCount > 0) {
        const sealed = await builder.seal();
        schedulePackUpload(sealed);
      } else {
        await builder.abort();
      }
    }

    await waitForUploads();
    if (uploadError) throw uploadError;
    signal.throwIfAborted();

    const contentSha256 = contentHash.digest('hex');
    const base = {
      format: CHUNK_MANIFEST_FORMAT as typeof CHUNK_MANIFEST_FORMAT,
      version: CHUNK_MANIFEST_VERSION,
      createdAt: new Date().toISOString(),
      archive: archiveName,
      encoding: 'gzip-members' as const,
      encryption: encrypted ? ('age' as const) : null,
      chunker: {
        algorithm: CHUNKER_V1.algorithm,
        min: CHUNKER_V1.min,
        avg: CHUNKER_V1.avg,
        max: CHUNKER_V1.max,
      },
      store: chunkStoreRelPathForManifest(manifestRelPath),
      chunks: chunkIds,
    };

    let manifest: ChunkManifest;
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

    const manifestBytes = serializeChunkManifest(manifest);
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    signal.throwIfAborted();
    await store.putManifest(manifestRelPath, manifestBytes, signal);

    const uniqueChunks = seenAll.size;
    const stats: LandChunkedArtifactStats = {
      chunks: chunkIds.length,
      uniqueChunks,
      newChunks,
      reusedChunks: uniqueChunks - newChunks,
      rawBytes,
      newRawBytes,
      newStoredBytes,
      packsWritten,
    };
    const log = [
      ...warnings,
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
    source.destroy();
    gunzip.destroy();
    await appendChain.catch(() => {});
    await waitForUploads();
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    source.destroy();
    gunzip.destroy();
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
