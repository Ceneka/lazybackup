/**
 * Conservative garbage collection for a chunk store.
 *
 * If any manifest cannot be read or parsed, GC skips the whole destination and
 * deletes nothing: an unreadable manifest may reference chunks that would
 * otherwise look unreferenced. Unreferenced chunks younger than `minAgeMs` are
 * kept so an in-flight landing (manifest not written yet) is not raided.
 */
import {
  MAX_MANIFEST_BYTES,
  chunkFileName,
  isSafeChunkFileName,
  manifestStoreResolvesToStore,
  parseChunkManifest,
  type ChunkManifest,
} from './manifest';
import type { ChunkStore } from './store';

export type GcChunkStoreOptions = {
  store: ChunkStore;
  /** Keep unreferenced chunks newer than this (default 1 hour). */
  minAgeMs?: number;
  signal?: AbortSignal;
};

export type GcChunkStoreResult = {
  skipped: boolean;
  reason?: string;
  manifests: number;
  referenced: number;
  deleted: number;
  deletedBytes: number;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

export async function gcChunkStore(
  options: GcChunkStoreOptions
): Promise<GcChunkStoreResult> {
  const { store, signal } = options;
  const minAgeMs = options.minAgeMs ?? 3_600_000;
  signal?.throwIfAborted();

  const skipped = (reason: string): GcChunkStoreResult => ({
    skipped: true,
    reason,
    manifests: 0,
    referenced: 0,
    deleted: 0,
    deletedBytes: 0,
  });

  let manifestPaths: string[];
  try {
    manifestPaths = await store.listManifests(signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    return skipped(`Failed to list manifests in ${store.label}: ${describeError(error)}`);
  }

  const manifests: Array<{ relPath: string; manifest: ChunkManifest }> = [];
  for (const relPath of manifestPaths) {
    signal?.throwIfAborted();
    try {
      const bytes = await store.readManifest(relPath, signal);
      if (bytes.byteLength > MAX_MANIFEST_BYTES) {
        throw new Error(
          `Chunk manifest ${relPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
        );
      }
      const manifest = parseChunkManifest(bytes);
      manifests.push({ relPath, manifest });
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return skipped(
        `Failed to read/parse chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`
      );
    }
  }

  const referenced = new Set<string>();
  for (const { relPath, manifest } of manifests) {
    if (!manifestStoreResolvesToStore(relPath, manifest.store)) continue;
    const encrypted = manifest.encryption === 'age';
    for (const id of manifest.chunks) {
      referenced.add(chunkFileName(id, encrypted));
    }
  }

  const chunks = await store.listChunks(signal);
  const now = Date.now();
  const toDelete: string[] = [];
  let deletedBytes = 0;
  for (const [name, info] of chunks) {
    if (!isSafeChunkFileName(name)) continue;
    if (referenced.has(name)) continue;
    if (now - info.mtimeMs < minAgeMs) continue;
    toDelete.push(name);
    deletedBytes += info.size;
  }

  if (toDelete.length > 0) {
    signal?.throwIfAborted();
    await store.deleteChunks(toDelete, signal);
  }

  if (store.sweepIncoming) {
    signal?.throwIfAborted();
    await store.sweepIncoming(minAgeMs, signal);
  }

  return {
    skipped: false,
    manifests: manifests.length,
    referenced: referenced.size,
    deleted: toDelete.length,
    deletedBytes,
  };
}
