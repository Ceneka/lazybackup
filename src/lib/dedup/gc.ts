/**
 * Conservative garbage collection for a pack-based chunk store.
 *
 * Skips the whole destination and deletes nothing if any manifest or index
 * cannot be read/parsed/decrypted, if a manifest references chunks with no
 * usable pack location, or if an index's pack size does not match the listed
 * pack. Only objects older than `minAgeMs` are deleted: dead packs (with their
 * indexes deleted first), orphan packs without an index, and indexes whose
 * pack is gone. Temp files are swept too.
 *
 * Canonical location per live chunk id is the lexicographically smallest
 * pack id among existing packs that contain it; a pack's live bytes is the sum
 * of lengths of ids for which it is canonical. `deadBytes` counts pack bytes
 * that remain after this pass and are not canonical live bytes (dead chunks
 * inside live packs plus dead packs kept by min age).
 */
import * as age from 'age-encryption';
import { mapWithConcurrency } from './concurrency';
import {
  MAX_MANIFEST_BYTES,
  manifestStoreResolvesToStore,
  parseChunkManifest,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packFileName,
  packIdFromIndexName,
  parseChunkIndex,
  type ChunkIndex,
} from './pack-index';
import type { ChunkStore, StoreObjectInfo } from './store';

const INDEX_READ_CONCURRENCY = 8;

export type GcIdentitiesProvider =
  | string[]
  | (() => Promise<string[] | null | undefined> | string[] | null | undefined);

export type GcChunkStoreOptions = {
  store: ChunkStore;
  /** Keep unreferenced / dead objects newer than this (default 1 hour). */
  minAgeMs?: number;
  /**
   * Age identities for decrypting `.idx.age` indexes. Resolved lazily only
   * when the store actually has encrypted indexes. A provider that throws or
   * returns no identities skips GC with a reason.
   */
  identities?: GcIdentitiesProvider;
  signal?: AbortSignal;
};

export type GcChunkStoreResult = {
  skipped: boolean;
  reason?: string;
  deletedPacks: number;
  deletedIndexes: number;
  /** Total size of pack files deleted in this pass (indexes not counted). */
  deletedBytes: number;
  /** Packs holding at least one canonical live chunk. */
  livePacks: number;
  /** Sum of canonical live chunk lengths across live packs. */
  liveBytes: number;
  /** Pack bytes that are not canonical live bytes (incl. dead packs). */
  deadBytes: number;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

async function decryptAgeBytes(bytes: Uint8Array, identities: string[]): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

type ParsedIndex = {
  info: StoreObjectInfo;
  name: string;
  packId: string;
  encrypted: boolean;
  index: ChunkIndex;
};

type IndexOutcome =
  | { ok: true; value: ParsedIndex }
  | { ok: false; name: string; error: string };

export async function gcChunkStore(
  options: GcChunkStoreOptions
): Promise<GcChunkStoreResult> {
  const { store, signal } = options;
  const minAgeMs = options.minAgeMs ?? 3_600_000;
  signal?.throwIfAborted();

  const skipped = (reason: string): GcChunkStoreResult => ({
    skipped: true,
    reason,
    deletedPacks: 0,
    deletedIndexes: 0,
    deletedBytes: 0,
    livePacks: 0,
    liveBytes: 0,
    deadBytes: 0,
  });

  let manifestPaths: string[];
  try {
    manifestPaths = await store.listManifests(signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    return skipped(`Failed to list manifests in ${store.label}: ${describeError(error)}`);
  }

  const liveIds = new Set<string>();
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
      if (!manifestStoreResolvesToStore(relPath, manifest.store)) continue;
      for (const id of manifest.chunks) liveIds.add(id);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return skipped(
        `Failed to read/parse chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`
      );
    }
  }

  let packs: StoreObjectInfo[];
  let indexInfos: StoreObjectInfo[];
  try {
    [packs, indexInfos] = await Promise.all([
      store.listPacks(signal),
      store.listIndexes(signal),
    ]);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    return skipped(
      `Failed to list chunk packs/indexes in ${store.label}: ${describeError(error)}`
    );
  }
  indexInfos = indexInfos.slice().sort((a, b) => a.name.localeCompare(b.name));
  const packById = new Map(packs.map((pack) => [pack.name, pack]));

  const hasEncryptedIndexes = indexInfos.some(
    (info) => isSafeIndexName(info.name) && isEncryptedIndexName(info.name)
  );
  let identities: string[] | null = null;
  if (hasEncryptedIndexes) {
    try {
      if (typeof options.identities === 'function') {
        identities = (await options.identities()) ?? null;
      } else {
        identities = options.identities ?? null;
      }
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return skipped(
        `Failed to resolve age identities for encrypted chunk indexes in ${store.label}: ${describeError(error)}`
      );
    }
    if (!identities || identities.length === 0) {
      return skipped(
        `Encrypted chunk indexes in ${store.label} require age identities to run chunk GC`
      );
    }
  }

  let outcomes: IndexOutcome[];
  try {
    outcomes = await mapWithConcurrency(
      indexInfos,
      INDEX_READ_CONCURRENCY,
      async (info): Promise<IndexOutcome> => {
        signal?.throwIfAborted();
        const name = info.name;
        if (!isSafeIndexName(name)) {
          return { ok: false, name, error: 'invalid chunk index name' };
        }
        const packId = packIdFromIndexName(name)!;
        const encrypted = isEncryptedIndexName(name);
        try {
          let bytes: Uint8Array = await store.readIndex(name, signal);
          if (encrypted) {
            if (!identities || identities.length === 0) {
              throw new Error('age identities are required to decrypt this index');
            }
            bytes = await decryptAgeBytes(bytes, identities);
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
          return {
            ok: true,
            value: { info, name, packId, encrypted, index },
          };
        } catch (error) {
          if (signal?.aborted) throw error;
          return { ok: false, name, error: describeError(error) };
        }
      }
    );
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    return skipped(`Failed to read chunk indexes in ${store.label}: ${describeError(error)}`);
  }

  const parsed: ParsedIndex[] = [];
  for (const outcome of outcomes) {
    if (!outcome.ok) {
      return skipped(
        `Failed to read/parse chunk index ${outcome.name} in ${store.label}: ${outcome.error}`
      );
    }
    parsed.push(outcome.value);
  }

  for (const entry of parsed) {
    const pack = packById.get(entry.packId);
    if (!pack) continue;
    if (entry.index.packSize !== pack.size) {
      return skipped(
        `Chunk index ${entry.name} in ${store.label} does not match pack ${packFileName(entry.packId)} size (${entry.index.packSize} vs ${pack.size})`
      );
    }
  }

  const canonicalById = new Map<string, { packId: string; length: number }>();
  for (const entry of parsed) {
    if (!packById.has(entry.packId)) continue;
    for (const [id, , length] of entry.index.chunks) {
      if (!liveIds.has(id)) continue;
      const current = canonicalById.get(id);
      if (!current || entry.packId < current.packId) {
        canonicalById.set(id, { packId: entry.packId, length });
      }
    }
  }

  const missingLive: string[] = [];
  for (const id of liveIds) {
    if (!canonicalById.has(id)) missingLive.push(id);
  }
  if (missingLive.length > 0) {
    missingLive.sort();
    return skipped(
      `Referenced chunks missing from ${store.label}: ${missingLive.length} live chunk(s) have no usable pack location (e.g. ${missingLive[0]})`
    );
  }

  const packLiveBytes = new Map<string, number>();
  for (const loc of canonicalById.values()) {
    packLiveBytes.set(loc.packId, (packLiveBytes.get(loc.packId) ?? 0) + loc.length);
  }
  for (const [packId, live] of packLiveBytes) {
    const pack = packById.get(packId);
    if (pack && live > pack.size) {
      return skipped(
        `Chunk index entries for pack ${packFileName(packId)} in ${store.label} exceed pack size (${live} > ${pack.size})`
      );
    }
  }

  const now = Date.now();
  const isOld = (info: StoreObjectInfo): boolean => now - info.mtimeMs >= minAgeMs;
  const indexesByPack = new Map<string, ParsedIndex[]>();
  for (const entry of parsed) {
    const list = indexesByPack.get(entry.packId) ?? [];
    list.push(entry);
    indexesByPack.set(entry.packId, list);
  }

  const packsToDelete: StoreObjectInfo[] = [];
  const indexesToDelete = new Map<string, ParsedIndex>();
  for (const pack of packs) {
    const live = packLiveBytes.get(pack.name) ?? 0;
    if (live > 0) continue;
    const packIndexes = indexesByPack.get(pack.name) ?? [];
    if (packIndexes.length === 0) {
      // Orphan pack (e.g. a cancelled landing uploaded the pack but no index).
      if (isOld(pack)) packsToDelete.push(pack);
      continue;
    }
    if (!isOld(pack)) continue;
    if (!packIndexes.every((entry) => isOld(entry.info))) continue;
    for (const entry of packIndexes) indexesToDelete.set(entry.name, entry);
    packsToDelete.push(pack);
  }
  for (const entry of parsed) {
    if (packById.has(entry.packId)) continue;
    if (isOld(entry.info)) indexesToDelete.set(entry.name, entry);
  }

  if (indexesToDelete.size > 0) {
    signal?.throwIfAborted();
    await store.deleteIndexes([...indexesToDelete.keys()], signal);
  }
  if (packsToDelete.length > 0) {
    signal?.throwIfAborted();
    await store.deletePacks(
      packsToDelete.map((pack) => pack.name),
      signal
    );
  }
  signal?.throwIfAborted();
  await store.sweepTemp(minAgeMs, signal);

  let livePacks = 0;
  let liveBytes = 0;
  let deadBytes = 0;
  const deletedPackIds = new Set(packsToDelete.map((pack) => pack.name));
  for (const pack of packs) {
    if (deletedPackIds.has(pack.name)) continue;
    const live = packLiveBytes.get(pack.name) ?? 0;
    if (live > 0) {
      livePacks += 1;
      liveBytes += live;
    }
    deadBytes += Math.max(0, pack.size - live);
  }

  const deletedBytes = packsToDelete.reduce((sum, pack) => sum + pack.size, 0);
  return {
    skipped: false,
    deletedPacks: packsToDelete.length,
    deletedIndexes: indexesToDelete.size,
    deletedBytes,
    livePacks,
    liveBytes,
    deadBytes,
  };
}
