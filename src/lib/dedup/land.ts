/**
 * Land an existing `.gz` artifact into a chunk store.
 *
 * The gzip stream is decompressed, split into FastCDC chunks, and each chunk is
 * stored once as an independent gzip member (optionally age-encrypted). The
 * manifest is written last, atomically: any failure or cancellation leaves no
 * manifest, and the orphan chunks are swept by GC later.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { createGunzip, gzip } from 'zlib';
import { assertAgeRecipient } from '@/lib/crypto/age';
import { createBandwidthGate } from './bandwidth';
import { CHUNKER_V1, chunkStream } from './chunker';
import { keyedChunkId, plainChunkId } from './chunk-id';
import {
  CHUNK_MANIFEST_FORMAT,
  CHUNK_MANIFEST_VERSION,
  MAX_MANIFEST_CHUNKS,
  assertSafeArchiveName,
  assertSafeManifestRelPath,
  chunkFileName,
  chunkManifestName,
  chunkStoreRelPathForManifest,
  serializeChunkManifest,
  serializeSealedChunkMetadata,
  type ChunkManifest,
} from './manifest';
import type { ChunkStore } from './store';

export type LandChunkedArtifactEncryption = {
  /** Age recipients (active + recovery) used for chunks and the sealed metadata. */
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
  bandwidthLimitKbps?: number | null;
  signal?: AbortSignal;
  concurrency?: number;
};

export type LandChunkedArtifactStats = {
  chunks: number;
  uniqueChunks: number;
  newChunks: number;
  reusedChunks: number;
  rawBytes: number;
  newRawBytes: number;
  newStoredBytes: number;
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

export async function landChunkedArtifact(
  options: LandChunkedArtifactOptions
): Promise<LandChunkedArtifactResult> {
  const { localFilePath, archiveName, store, manifestRelPath } = options;
  const encrypted = options.encryption !== null && options.encryption !== undefined;
  const concurrency = options.concurrency ?? 4;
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

  const existing = await store.listChunks(options.signal);
  options.signal?.throwIfAborted();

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
  const gate = createBandwidthGate(options.bandwidthLimitKbps);
  const tasks = new Set<Promise<void>>();
  let uploadError: unknown = null;

  const seenNew = new Set<string>();
  const seenAll = new Set<string>();
  const chunkIds: string[] = [];
  const contentHash = createHash('sha256');
  let rawBytes = 0;
  let newChunks = 0;
  let newRawBytes = 0;
  let newStoredBytes = 0;

  const waitForUploads = async (): Promise<void> => {
    while (tasks.size > 0) {
      await Promise.all([...tasks]);
    }
  };

  const scheduleUpload = (chunk: Buffer, name: string): void => {
    let task: Promise<void>;
    task = (async () => {
      try {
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
        if (gate) await gate.wait(stored.byteLength, signal);
        signal.throwIfAborted();
        await store.putChunk(name, stored, signal);
        newStoredBytes += stored.byteLength;
      } catch (error) {
        if (!uploadError) {
          uploadError = error;
          controller.abort(error instanceof Error ? error : new Error(String(error)));
        }
      } finally {
        semaphore.release();
      }
    })();
    tasks.add(task);
    void task.finally(() => {
      tasks.delete(task);
    });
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
      const name = chunkFileName(id, encrypted);
      chunkIds.push(id);
      assertArchiveChunkCount(chunkIds.length);
      seenAll.add(name);

      if (existing.has(name) || seenNew.has(name)) continue;
      seenNew.add(name);
      newChunks += 1;
      newRawBytes += chunk.length;

      await semaphore.acquire(signal);
      if (uploadError) {
        semaphore.release();
        throw uploadError;
      }
      scheduleUpload(chunk, name);
    }

    await waitForUploads();
    if (uploadError) throw uploadError;
    signal.throwIfAborted();

    await store.flush(signal);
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
    };
    const log = [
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
    await waitForUploads();
    throw error;
  } finally {
    externalSignal?.removeEventListener('abort', onExternalAbort);
    source.destroy();
    gunzip.destroy();
  }
}
