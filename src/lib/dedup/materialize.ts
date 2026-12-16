/**
 * Materialize a chunked artifact back into a plain `.gz` file.
 *
 * Every chunk is an independent gzip member: decrypted (if age-encrypted),
 * verified (gunzip, and chunk id hash when unencrypted) and appended in
 * manifest order. The result is a valid multi-member gzip file equivalent to
 * the original artifact, so existing restore code can consume it unchanged.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import type { FileHandle } from 'fs/promises';
import fs from 'fs/promises';
import path from 'path';
import { gunzipSync } from 'zlib';
import { encryptLocalFile } from '@/lib/crypto/files';
import { CHUNKER_V1 } from './chunker';
import {
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  assertSafeManifestRelPath,
  chunkFileName,
  chunkIdFromFileName,
  parseChunkManifest,
  parseSealedChunkMetadata,
  type ChunkManifest,
} from './manifest';
import {
  ChunkMissingError,
  isChunkMissingError,
  type ChunkStore,
} from './store';

const SSH_BATCH_SIZE = 32;
const PREFETCH_CONCURRENCY = 4;

export type MaterializeChunkedArtifactOptions = {
  store: ChunkStore;
  manifestRelPath: string;
  expectedManifestSha256?: string | null;
  outputDir: string;
  /** Already-read manifest bytes (verified by the caller); avoids a second read. */
  manifestBytes?: Uint8Array;
  /** Age identities needed to decrypt chunks/sealed metadata (encrypted manifests). */
  identities?: string[];
  /** Encrypted manifests: also encrypt the materialized `.gz` to `<archive>.age`. */
  reencryptRecipients?: string[];
  signal?: AbortSignal;
  concurrency?: number;
};

export type MaterializeChunkedArtifactResult = {
  localPath: string;
  archiveName: string;
  manifest: ChunkManifest;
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

async function writeAll(
  handle: FileHandle,
  bytes: Buffer,
  position: number
): Promise<number> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.length - offset,
      position + offset
    );
    if (!bytesWritten || bytesWritten <= 0) {
      throw new Error('Failed to write materialized chunked artifact');
    }
    offset += bytesWritten;
  }
  return position + offset;
}

export async function materializeChunkedArtifact(
  options: MaterializeChunkedArtifactOptions
): Promise<MaterializeChunkedArtifactResult> {
  const {
    store,
    manifestRelPath,
    expectedManifestSha256,
    outputDir,
    identities,
    reencryptRecipients,
  } = options;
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

  await fs.mkdir(outputDir, { recursive: true });
  const outputPath = path.join(outputDir, manifest.archive);
  const contentHash = createHash('sha256');
  let totalRawBytes = 0;
  let writePosition = 0;
  let handle: FileHandle | null = null;
  let materialized = false;

  const processChunk = async (id: string, bytes: Uint8Array): Promise<void> => {
    options.signal?.throwIfAborted();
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
    const maxOutputLength = Math.min(CHUNKER_V1.max, remainingRaw);
    let rawBytes: Buffer;
    try {
      rawBytes = gunzipSync(gzipBytes, { maxOutputLength });
    } catch (error) {
      throw new Error(
        `Chunk integrity check failed: chunk ${id} in ${manifestRelPath} is not a valid gzip member within the size limit: ${describeError(error)}`
      );
    }

    if (!encrypted) {
      const actualId = createHash('sha256').update(rawBytes).digest('hex');
      if (actualId !== id) {
        throw new Error(
          `Chunk integrity check failed: chunk ${id} in ${manifestRelPath} does not match its sha256 (${actualId})`
        );
      }
    }

    const chunkLength = rawBytes.length;
    if (totalRawBytes + chunkLength > expectedRawSize) {
      throw new Error(
        `Chunked artifact integrity check failed for ${manifestRelPath}: chunk ${id} exceeds expected raw size ${expectedRawSize}`
      );
    }
    contentHash.update(rawBytes);
    totalRawBytes += chunkLength;
    options.signal?.throwIfAborted();
    writePosition = await writeAll(handle!, gzipBytes, writePosition);
  };

  const missingChunkError = (id: string): Error =>
    new Error(chunkMissingMessage(id, manifestRelPath, store.label));

  try {
    handle = await fs.open(outputPath, 'w', 0o600);
    await handle.chmod(0o600).catch(() => {});

    const ids = manifest.chunks;
    if (store.readChunks) {
      // Batch-capable store (SSH): fetch up to 32 distinct chunk files per tar
      // stream, then process them strictly in manifest order.
      for (let start = 0; start < ids.length; start += SSH_BATCH_SIZE) {
        options.signal?.throwIfAborted();
        const batchIds = ids.slice(start, start + SSH_BATCH_SIZE);
        const namesById = batchIds.map((id) => chunkFileName(id, encrypted));
        const uniqueNames = [...new Set(namesById)];
        let loaded: Map<string, Uint8Array>;
        try {
          loaded = await store.readChunks(uniqueNames, options.signal);
        } catch (error) {
          if (error instanceof ChunkMissingError || isChunkMissingError(error)) {
            const missingName =
              error instanceof ChunkMissingError ? error.chunkName : undefined;
            const missingId = missingName ? chunkIdFromFileName(missingName) : null;
            throw missingChunkError(missingId ?? batchIds[0]!);
          }
          throw error;
        }
        for (let offset = 0; offset < batchIds.length; offset += 1) {
          const id = batchIds[offset]!;
          const name = namesById[offset]!;
          const bytes = loaded.get(name);
          if (!bytes) throw missingChunkError(id);
          await processChunk(id, bytes);
        }
      }
    } else {
      const names = ids.map((id) => chunkFileName(id, encrypted));
      const concurrency = Math.max(
        1,
        Math.floor(options.concurrency ?? PREFETCH_CONCURRENCY)
      );
      const prefetched = new Map<number, Promise<Uint8Array>>();
      const startRead = (index: number) => {
        if (prefetched.has(index)) return;
        const name = names[index]!;
        const promise = Promise.resolve().then(() =>
          store.readChunk(name, options.signal)
        );
        // Mark handled: a later prefetch failure must not become an unhandled
        // rejection if an earlier chunk fails first and the loop exits.
        promise.catch(() => {});
        prefetched.set(index, promise);
      };

      for (let index = 0; index < ids.length; index += 1) {
        options.signal?.throwIfAborted();
        const prefetchEnd = Math.min(ids.length, index + concurrency);
        for (let next = index; next < prefetchEnd; next += 1) startRead(next);
        const id = ids[index]!;
        const promise = prefetched.get(index)!;
        let bytes: Uint8Array;
        try {
          bytes = await promise;
        } catch (error) {
          if (error instanceof ChunkMissingError || isChunkMissingError(error)) {
            throw missingChunkError(id);
          }
          throw error;
        }
        prefetched.delete(index);
        await processChunk(id, bytes);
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

    await handle.close();
    handle = null;
    materialized = true;
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (!materialized) await fs.rm(outputPath, { force: true }).catch(() => {});
  }

  let localPath = outputPath;
  if (encrypted && reencryptRecipients && reencryptRecipients.length > 0) {
    const encryptedFile = await encryptLocalFile(
      outputPath,
      reencryptRecipients,
      `${outputPath}.age`,
      { signal: options.signal }
    );
    localPath = encryptedFile.outPath;
  }

  return { localPath, archiveName: manifest.archive, manifest };
}
