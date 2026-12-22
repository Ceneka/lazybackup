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
 *
 * After the deletion pass, conservative repack/consolidation may copy
 * canonical live blobs as-is into new packs: packs older than `minAgeMs` that
 * are more than 50% dead, or small packs (< packTargetBytes / 4) when at least
 * 8 such packs of the same encryption mode exist. New packs and their indexes
 * are all uploaded before any old index/pack is deleted (indexes first), so a
 * crash leaves at worst duplicate copies resolved by the canonical rule.
 */
import * as age from 'age-encryption';
import fs from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { verifyStoredChunk } from './chunk-verify';
import { CHUNK_ID_BYTES, ChunkTable, NO_VALUE, createParseGarbageHint } from './chunk-table';
import { mapWithConcurrency } from './concurrency';
import {
  MAX_MANIFEST_BYTES,
  MAX_STORED_CHUNK_BYTES,
  manifestStoreResolvesToStore,
  parseChunkManifest,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_INDEX_ENTRIES,
  MAX_PACK_BYTES,
  PACK_TARGET_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packFileName,
  packIdFromIndexName,
  parseChunkIndex,
  type PackRange,
} from './pack-index';
import {
  buildPackIndex,
  createPackBuilder,
  shouldSealPack,
  type PackBuilder,
  type SealedPack,
} from './pack-builder';
import { readIndexDecoded } from './index-cache';
import type { ChunkStore, StoreObjectInfo } from './store';

const INDEX_READ_CONCURRENCY = 8;
const DEFAULT_REPACK_MAX_READ_BYTES = 256 * 1024 * 1024; // 256 MiB
const SMALL_PACK_MIN_COUNT = 8;

/**
 * Whether a pack may be consolidated as a small pack. Packs that already hit
 * the 65,536-entry index cap are never treated as mergeable small packs: they
 * are bounded by entry count, not target bytes, and merging them would just
 * rewrite a full index.
 */
export function isMergeableSmallPack(options: {
  packSize: number;
  chunkCount: number;
  packTargetBytes: number;
}): boolean {
  return (
    options.packSize < options.packTargetBytes / 4 &&
    options.chunkCount < MAX_INDEX_ENTRIES
  );
}

export type GcIdentitiesProvider =
  | string[]
  | (() => Promise<string[] | null | undefined> | string[] | null | undefined);

export type GcRecipientsProvider =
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
  /**
   * Age recipients for re-encrypting pack indexes written by repack/consolidation
   * in encrypted stores. Resolved lazily only when encrypted repack candidates
   * exist; if it fails or returns none, only repack is skipped (deletions still
   * apply) and `repackSkippedReason` explains why.
   */
  recipients?: GcRecipientsProvider;
  /** Set false to disable repack and small-pack consolidation entirely. */
  repack?: boolean;
  /** Cap on pack bytes read/rewritten by repack per GC run (default 256 MiB). */
  repackMaxReadBytes?: number;
  /** Target size for new packs written by repack (default 16 MiB). */
  packTargetBytes?: number;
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
  /** Old packs retired by repack/consolidation (replaced by new packs). */
  repackedPacks: number;
  /** New packs written by repack/consolidation. */
  repackWrittenPacks: number;
  /** Total size of the new packs written by repack/consolidation. */
  repackedBytes: number;
  /** Why repack/consolidation was skipped (missing recipients, error, ...). */
  repackSkippedReason?: string;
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

/** What GC keeps of a parsed index: its entries are folded into the live table. */
type ParsedIndex = {
  info: StoreObjectInfo;
  name: string;
  packId: string;
  encrypted: boolean;
  packSize: number;
  chunkCount: number;
};

type IndexOutcome =
  | { ok: true; value: ParsedIndex }
  | { ok: false; name: string; error: string };

// Live table columns: one entry per chunk id referenced by a manifest.
/** Sorted position of the index giving the canonical location, or NO_VALUE. */
const COL_CANON_INDEX = 0;
const COL_CANON_OFFSET = 1;
const COL_CANON_LENGTH = 2;

type RepackCandidate = {
  pack: StoreObjectInfo;
  encrypted: boolean;
  /** Live-table entries whose canonical location is this pack (any order). */
  liveEntries: Uint32Array;
  liveBytes: number;
  indexNames: string[];
};

/**
 * Add every chunk id of one manifest to the live set; the parsed manifest
 * dies here. Returns the manifest JSON bytes parsed (garbage hint). Stores
 * with a manifest cache (S3/SSH) hand over binary ids, often without a
 * download or a JSON parse.
 */
async function addManifestToLiveSet(
  store: ChunkStore,
  relPath: string,
  live: ChunkTable,
  signal?: AbortSignal
): Promise<number> {
  if (store.readManifestLiveChunkIds) {
    const { ids, parsedBytes } = await store.readManifestLiveChunkIds(relPath, signal);
    for (let offset = 0; offset < ids.byteLength; offset += CHUNK_ID_BYTES) {
      live.insert(ids, offset);
    }
    return parsedBytes;
  }
  const bytes = await store.readManifest(relPath, signal);
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Chunk manifest ${relPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`
    );
  }
  const manifest = parseChunkManifest(bytes);
  if (manifestStoreResolvesToStore(relPath, manifest.store)) {
    for (const id of manifest.chunks) live.insertHex(id);
  }
  return bytes.byteLength;
}

type StagedPack = {
  sealed: SealedPack;
  encrypted: boolean;
  recipients: string[];
};

function emptyResult(overrides: Partial<GcChunkStoreResult> = {}): GcChunkStoreResult {
  return {
    skipped: false,
    deletedPacks: 0,
    deletedIndexes: 0,
    deletedBytes: 0,
    livePacks: 0,
    liveBytes: 0,
    deadBytes: 0,
    repackedPacks: 0,
    repackWrittenPacks: 0,
    repackedBytes: 0,
    ...overrides,
  };
}

export async function gcChunkStore(
  options: GcChunkStoreOptions
): Promise<GcChunkStoreResult> {
  const { store, signal } = options;
  const minAgeMs = options.minAgeMs ?? 3_600_000;
  signal?.throwIfAborted();

  const packTargetBytes = options.packTargetBytes ?? PACK_TARGET_BYTES;
  if (!Number.isInteger(packTargetBytes) || packTargetBytes < 1) {
    throw new Error('packTargetBytes must be a positive integer');
  }
  const maxPackTarget = MAX_PACK_BYTES - MAX_STORED_CHUNK_BYTES;
  if (packTargetBytes > maxPackTarget) {
    throw new Error(`packTargetBytes must be at most ${maxPackTarget}`);
  }
  const repackMaxReadBytes =
    options.repackMaxReadBytes ?? DEFAULT_REPACK_MAX_READ_BYTES;
  if (!Number.isInteger(repackMaxReadBytes) || repackMaxReadBytes < 0) {
    throw new Error('repackMaxReadBytes must be a non-negative integer');
  }

  const skipped = (reason: string): GcChunkStoreResult =>
    emptyResult({ skipped: true, reason });

  let manifestPaths: string[];
  try {
    manifestPaths = await store.listManifests(signal);
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    return skipped(`Failed to list manifests in ${store.label}: ${describeError(error)}`);
  }

  // Live ids in a compact table, one manifest at a time. Columns hold each
  // id's canonical location: the smallest pack id among existing packs that
  // contain it (first index in name order on a tie).
  const liveIds = new ChunkTable({ u32Columns: [NO_VALUE, 0, 0] });
  const garbageHint = createParseGarbageHint();
  for (const relPath of manifestPaths) {
    signal?.throwIfAborted();
    try {
      garbageHint(await addManifestToLiveSet(store, relPath, liveIds, signal));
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
  const positionPackIds = indexInfos.map((info) =>
    isSafeIndexName(info.name) ? packIdFromIndexName(info.name)! : ''
  );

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
      async (info, position): Promise<IndexOutcome> => {
        signal?.throwIfAborted();
        const name = info.name;
        if (!isSafeIndexName(name)) {
          return { ok: false, name, error: 'invalid chunk index name' };
        }
        const packId = packIdFromIndexName(name)!;
        const encrypted = isEncryptedIndexName(name);
        try {
          // A cached copy that fails to decrypt/parse is dropped and re-read once.
          const index = await readIndexDecoded(
            store,
            name,
            async (raw) => {
              let bytes: Uint8Array = raw;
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
              return parseChunkIndex(bytes, {
                packId,
                encryption: encrypted ? 'age' : 'none',
              });
            },
            signal
          );
          garbageHint(info.size);
          if (packById.has(packId)) {
            // Fold into the canonical columns now (synchronous, so workers
            // never interleave): smallest pack id wins, then the earlier
            // index in name order, exactly as a sequential scan would.
            for (const [id, offset, length] of index.chunks) {
              const entry = liveIds.findHex(id);
              if (entry < 0) continue;
              const current = liveIds.getU32(COL_CANON_INDEX, entry);
              if (current !== NO_VALUE) {
                const currentPackId = positionPackIds[current]!;
                if (packId > currentPackId) continue;
                if (packId === currentPackId && position > current) continue;
              }
              liveIds.setU32(COL_CANON_INDEX, entry, position);
              liveIds.setU32(COL_CANON_OFFSET, entry, offset);
              liveIds.setU32(COL_CANON_LENGTH, entry, length);
            }
          }
          return {
            ok: true,
            value: {
              info,
              name,
              packId,
              encrypted,
              packSize: index.packSize,
              chunkCount: index.chunks.length,
            },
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
    if (entry.packSize !== pack.size) {
      return skipped(
        `Chunk index ${entry.name} in ${store.label} does not match pack ${packFileName(entry.packId)} size (${entry.packSize} vs ${pack.size})`
      );
    }
  }

  let missingCount = 0;
  let smallestMissing = -1;
  const liveBytesByPosition = new Float64Array(indexInfos.length);
  for (let entry = 0; entry < liveIds.size; entry += 1) {
    const position = liveIds.getU32(COL_CANON_INDEX, entry);
    if (position === NO_VALUE) {
      missingCount += 1;
      if (smallestMissing < 0 || liveIds.compareKeys(entry, smallestMissing) < 0) {
        smallestMissing = entry;
      }
      continue;
    }
    liveBytesByPosition[position] += liveIds.getU32(COL_CANON_LENGTH, entry);
  }
  if (missingCount > 0) {
    return skipped(
      `Referenced chunks missing from ${store.label}: ${missingCount} live chunk(s) have no usable pack location (e.g. ${liveIds.keyHex(smallestMissing)})`
    );
  }

  // Per-pack canonical live bytes. Ascending index positions give the same
  // pack order as inserting canonical locations during a sequential scan
  // (a chunk's first index in name order is its canonical one).
  const packLiveBytes = new Map<string, number>();
  for (let position = 0; position < liveBytesByPosition.length; position += 1) {
    const bytes = liveBytesByPosition[position]!;
    if (bytes <= 0) continue;
    const packId = positionPackIds[position]!;
    packLiveBytes.set(packId, (packLiveBytes.get(packId) ?? 0) + bytes);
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

  let indexesToDeleteArray = [...indexesToDelete.values()];
  let packsToDeleteArray = packsToDelete;
  if (store.filterDeletableIndexNames) {
    signal?.throwIfAborted();
    const allowedNames = new Set(
      await store.filterDeletableIndexNames(
        indexesToDeleteArray.map((entry) => entry.name),
        signal
      )
    );
    indexesToDeleteArray = indexesToDeleteArray.filter((entry) =>
      allowedNames.has(entry.name)
    );
  }
  if (store.filterDeletablePackIds) {
    signal?.throwIfAborted();
    const allowedPackIds = new Set(
      await store.filterDeletablePackIds(
        packsToDeleteArray.map((pack) => pack.name),
        signal
      )
    );
    packsToDeleteArray = packsToDeleteArray.filter((pack) =>
      allowedPackIds.has(pack.name)
    );
  }
  const deletedIndexNames = new Set(indexesToDeleteArray.map((entry) => entry.name));
  const deletedPackNames = new Set(packsToDeleteArray.map((pack) => pack.name));
  const deletedBytes = packsToDeleteArray.reduce((sum, pack) => sum + pack.size, 0);
  if (indexesToDeleteArray.length > 0) {
    signal?.throwIfAborted();
    await store.deleteIndexes(
      indexesToDeleteArray.map((entry) => entry.name),
      signal
    );
  }
  if (packsToDeleteArray.length > 0) {
    signal?.throwIfAborted();
    await store.deletePacks(
      packsToDeleteArray.map((pack) => pack.name),
      signal
    );
  }
  signal?.throwIfAborted();
  await store.sweepTemp(minAgeMs, signal);

  let livePacks = 0;
  let liveBytes = 0;
  let deadBytes = 0;
  for (const pack of packs) {
    if (deletedPackNames.has(pack.name)) continue;
    const live = packLiveBytes.get(pack.name) ?? 0;
    if (live > 0) {
      livePacks += 1;
      liveBytes += live;
    }
    deadBytes += Math.max(0, pack.size - live);
  }

  const result = emptyResult({
    deletedPacks: deletedPackNames.size,
    deletedIndexes: deletedIndexNames.size,
    deletedBytes,
    livePacks,
    liveBytes,
    deadBytes,
  });

  if (options.repack !== false) {
    const repackNotes: string[] = [];
    let stagingDir: string | null = null;
    try {
      // Canonical live entries grouped by pack (counting sort over packs);
      // a candidate sorts its own group by offset when it is copied.
      const packOrdinals = new Map<string, number>();
      const ordinalByPosition = new Uint32Array(positionPackIds.length);
      for (let position = 0; position < positionPackIds.length; position += 1) {
        const packId = positionPackIds[position]!;
        let ordinal = packOrdinals.get(packId);
        if (ordinal === undefined) {
          ordinal = packOrdinals.size;
          packOrdinals.set(packId, ordinal);
        }
        ordinalByPosition[position] = ordinal;
      }
      const groupStart = new Uint32Array(packOrdinals.size + 1);
      for (let entry = 0; entry < liveIds.size; entry += 1) {
        groupStart[ordinalByPosition[liveIds.getU32(COL_CANON_INDEX, entry)]! + 1] += 1;
      }
      for (let ordinal = 0; ordinal < packOrdinals.size; ordinal += 1) {
        groupStart[ordinal + 1] += groupStart[ordinal]!;
      }
      const grouped = new Uint32Array(liveIds.size);
      const fill = groupStart.slice(0, packOrdinals.size);
      for (let entry = 0; entry < liveIds.size; entry += 1) {
        const ordinal = ordinalByPosition[liveIds.getU32(COL_CANON_INDEX, entry)]!;
        grouped[fill[ordinal]!] = entry;
        fill[ordinal] += 1;
      }
      /** A candidate's canonical entries by offset (then id): one pack's worth at a time. */
      const sortedEntries = (
        candidate: RepackCandidate
      ): Array<{ entry: number; offset: number; length: number }> => {
        const list = Array.from(candidate.liveEntries, (entry) => ({
          entry,
          offset: liveIds.getU32(COL_CANON_OFFSET, entry),
          length: liveIds.getU32(COL_CANON_LENGTH, entry),
        }));
        list.sort((a, b) => a.offset - b.offset || liveIds.compareKeys(a.entry, b.entry));
        return list;
      };
      const canonicalEntriesOf = (packId: string): Uint32Array => {
        const ordinal = packOrdinals.get(packId);
        if (ordinal === undefined) return new Uint32Array(0);
        return grouped.subarray(groupStart[ordinal]!, groupStart[ordinal + 1]!);
      };

      const deadByMode = new Map<boolean, RepackCandidate[]>();
      const smallByMode = new Map<boolean, RepackCandidate[]>();
      for (const pack of packs) {
        if (deletedPackNames.has(pack.name)) continue;
        const live = packLiveBytes.get(pack.name) ?? 0;
        if (live <= 0 || !isOld(pack)) continue;
        const packIndexes = indexesByPack.get(pack.name) ?? [];
        if (packIndexes.length === 0) continue;
        const modes = new Set(packIndexes.map((entry) => entry.encrypted));
        if (modes.size !== 1) continue;
        const encrypted = packIndexes[0]!.encrypted;
        const liveEntries = canonicalEntriesOf(pack.name);
        let entryBytes = 0;
        for (const entry of liveEntries) {
          entryBytes += liveIds.getU32(COL_CANON_LENGTH, entry);
        }
        if (entryBytes !== live) continue;
        const candidate: RepackCandidate = {
          pack,
          encrypted,
          liveEntries,
          liveBytes: live,
          indexNames: packIndexes.map((entry) => entry.name),
        };
        if (pack.size - live > pack.size / 2) {
          const list = deadByMode.get(encrypted) ?? [];
          list.push(candidate);
          deadByMode.set(encrypted, list);
        }
        const indexChunkCount = packIndexes.reduce(
          (sum, entry) => sum + entry.chunkCount,
          0
        );
        if (
          isMergeableSmallPack({
            packSize: pack.size,
            chunkCount: indexChunkCount,
            packTargetBytes,
          })
        ) {
          const list = smallByMode.get(encrypted) ?? [];
          list.push(candidate);
          smallByMode.set(encrypted, list);
        }
      }

      const candidatesByMode = new Map<boolean, RepackCandidate[]>();
      for (const mode of [false, true]) {
        const chosen = new Map<string, RepackCandidate>();
        for (const c of deadByMode.get(mode) ?? []) chosen.set(c.pack.name, c);
        const small = smallByMode.get(mode) ?? [];
        if (small.length >= SMALL_PACK_MIN_COUNT) {
          for (const c of small) chosen.set(c.pack.name, c);
        }
        if (chosen.size > 0) {
          candidatesByMode.set(
            mode,
            [...chosen.values()].sort((a, b) => a.pack.name.localeCompare(b.pack.name))
          );
        }
      }

      if (candidatesByMode.size > 0) {
        let remainingBudget = repackMaxReadBytes;
        const selectedByMode: Array<{
          encrypted: boolean;
          recipients: string[];
          candidates: RepackCandidate[];
        }> = [];
        for (const mode of [false, true]) {
          const candidates = candidatesByMode.get(mode);
          if (!candidates || candidates.length === 0) continue;
          if (remainingBudget <= 0) continue;
          if (!candidates.some((candidate) => candidate.liveBytes <= remainingBudget)) {
            continue;
          }
          let recipients: string[] = [];
          if (mode) {
            try {
              if (typeof options.recipients === 'function') {
                recipients = (await options.recipients()) ?? [];
              } else {
                recipients = options.recipients ?? [];
              }
            } catch (error) {
              if (signal?.aborted) throw abortError(signal);
              repackNotes.push(
                `Failed to resolve age recipients for repacking encrypted chunk packs in ${store.label}: ${describeError(error)}`
              );
              continue;
            }
            if (recipients.length === 0) {
              repackNotes.push(
                `No age recipients available to repack encrypted chunk packs in ${store.label}`
              );
              continue;
            }
          }
          const chosen: RepackCandidate[] = [];
          for (const candidate of candidates) {
            if (candidate.liveBytes > remainingBudget) continue;
            chosen.push(candidate);
            remainingBudget -= candidate.liveBytes;
          }
          if (chosen.length > 0) {
            selectedByMode.push({ encrypted: mode, recipients, candidates: chosen });
          }
        }

        if (selectedByMode.length > 0) {
          let packCounter = 0;
          let builder: PackBuilder | null = null;
          let builderMode: boolean | null = null;
          let builderRecipients: string[] = [];
          const stagedPacks: StagedPack[] = [];

          const ensureStagingDir = async (): Promise<string> => {
            if (!stagingDir) {
              stagingDir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-dedup-repack-'));
              await fs.chmod(stagingDir, 0o700);
            }
            return stagingDir;
          };

          const sealCurrent = async (): Promise<void> => {
            if (!builder) return;
            const current = builder;
            const mode = builderMode!;
            const recipients = builderRecipients;
            builder = null;
            builderMode = null;
            builderRecipients = [];
            if (current.entryCount === 0) {
              await current.abort();
              return;
            }
            const sealed = await current.seal();
            stagedPacks.push({ sealed, encrypted: mode, recipients });
          };

          const appendBlob = async (
            id: string,
            bytes: Uint8Array,
            encrypted: boolean,
            recipients: string[]
          ): Promise<void> => {
            if (!builder) {
              const dir = await ensureStagingDir();
              const fileName = `repack-${packCounter}.tmp`;
              packCounter += 1;
              builder = await createPackBuilder(dir, fileName);
              builderMode = encrypted;
              builderRecipients = recipients;
            } else if (builderMode !== encrypted) {
              throw new Error('Internal error: mixed encryption modes in one repack pack');
            }
            await builder.append(id, bytes);
            if (shouldSealPack(builder, packTargetBytes)) await sealCurrent();
          };

          for (const group of selectedByMode) {
            signal?.throwIfAborted();
            for (const candidate of group.candidates) {
              signal?.throwIfAborted();
              const entries = sortedEntries(candidate);
              const ranges: PackRange[] = [];
              for (let i = 0; i < entries.length; ) {
                const first = entries[i]!;
                let length = first.length;
                let j = i + 1;
                while (
                  j < entries.length &&
                  entries[j]!.offset === first.offset + length
                ) {
                  length += entries[j]!.length;
                  j += 1;
                }
                ranges.push({ offset: first.offset, length });
                i = j;
              }
              const chunks = await store.readPackRanges(
                candidate.pack.name,
                ranges,
                signal
              );
              if (chunks.length !== ranges.length) {
                throw new Error(
                  `Pack ${packFileName(candidate.pack.name)} range read returned ${chunks.length} ranges, expected ${ranges.length}`
                );
              }
              let entryIndex = 0;
              // Validate the whole candidate before appending any of its
              // blobs: a corrupt chunk must never be laundered into a new pack
              // with a fresh, valid pack hash.
              const candidateBlobs: Array<{ id: string; bytes: Uint8Array }> = [];
              for (let r = 0; r < ranges.length; r += 1) {
                const range = ranges[r]!;
                const bytes = chunks[r]!;
                if (bytes.byteLength !== range.length) {
                  throw new Error(
                    `Pack ${packFileName(candidate.pack.name)} range ${range.offset}+${range.length} returned ${bytes.byteLength} bytes`
                  );
                }
                let cursor = 0;
                const rangeEnd = range.offset + range.length;
                while (entryIndex < entries.length) {
                  const entry = entries[entryIndex]!;
                  if (entry.offset < range.offset) {
                    throw new Error(
                      `Internal error: unordered canonical entries for pack ${packFileName(candidate.pack.name)}`
                    );
                  }
                  if (entry.offset >= rangeEnd) break;
                  if (entry.offset !== range.offset + cursor) {
                    throw new Error(
                      `Internal error: non-contiguous canonical entries for pack ${packFileName(candidate.pack.name)}`
                    );
                  }
                  const slice = bytes.subarray(cursor, cursor + entry.length);
                  if (slice.byteLength !== entry.length) {
                    throw new Error(
                      `Internal error: short slice for chunk ${liveIds.keyHex(entry.entry)} in pack ${packFileName(candidate.pack.name)}`
                    );
                  }
                  const id = liveIds.keyHex(entry.entry);
                  const checked = await verifyStoredChunk(id, slice, {
                    encrypted: group.encrypted,
                    identities: identities ?? undefined,
                  });
                  if (!checked.ok) {
                    // Give up on the whole repack, not only on this pack: a
                    // sibling candidate may hold the last healthy copy of this
                    // chunk as a non-canonical duplicate, and retiring that
                    // sibling would delete it before Repair can use it.
                    throw new Error(
                      `pack ${packFileName(candidate.pack.name)}: chunk ${id} failed its integrity check (${checked.reason}); nothing was repacked, run a deep Verify`
                    );
                  }
                  candidateBlobs.push({ id, bytes: slice });
                  cursor += entry.length;
                  entryIndex += 1;
                }
                if (cursor !== range.length) {
                  throw new Error(
                    `Internal error: canonical entries do not cover range ${range.offset}+${range.length} in pack ${packFileName(candidate.pack.name)}`
                  );
                }
              }
              if (entryIndex !== entries.length) {
                throw new Error(
                  `Internal error: canonical entries not fully read for pack ${packFileName(candidate.pack.name)}`
                );
              }
              for (const blob of candidateBlobs) {
                await appendBlob(
                  blob.id,
                  blob.bytes,
                  group.encrypted,
                  group.recipients
                );
              }
            }
            await sealCurrent();
          }

          const selectedCandidates = selectedByMode.flatMap(
            (group) => group.candidates
          );
          const selectedPackIds = new Set(
            selectedCandidates.map((candidate) => candidate.pack.name)
          );
          // A new pack can be byte-identical to one old pack (e.g. a small pack
          // that was fully live and happened to land alone). Never overwrite
          // and then delete the same pack id: keep the old pack untouched.
          const keptOldIds = new Set<string>();
          const uploadPacks: StagedPack[] = [];
          for (const staged of stagedPacks) {
            if (selectedPackIds.has(staged.sealed.packId)) {
              keptOldIds.add(staged.sealed.packId);
              continue;
            }
            uploadPacks.push(staged);
          }
          const effectiveCandidates = selectedCandidates.filter(
            (candidate) => !keptOldIds.has(candidate.pack.name)
          );
          if (effectiveCandidates.length > 0 && uploadPacks.length === 0) {
            throw new Error('Repack produced no new packs to replace old packs');
          }

          const uploaded: SealedPack[] = [];
          if (effectiveCandidates.length > 0) {
            for (const staged of uploadPacks) {
              signal?.throwIfAborted();
              await store.putPack(staged.sealed.packId, staged.sealed.filePath, signal);
              signal?.throwIfAborted();
              const built = await buildPackIndex(
                staged.sealed,
                staged.encrypted,
                staged.encrypted ? staged.recipients : []
              );
              signal?.throwIfAborted();
              await store.putIndex(built.name, built.bytes, signal);
              uploaded.push(staged.sealed);
            }

            const uploadedIds = new ChunkTable();
            for (const sealed of uploaded) {
              for (const [id] of sealed.entries) uploadedIds.insertHex(id);
            }
            for (const candidate of effectiveCandidates) {
              for (const { entry } of sortedEntries(candidate)) {
                const key = liveIds.keyLocation(entry);
                if (uploadedIds.find(key.bytes, key.offset) < 0) {
                  throw new Error(
                    `Repack did not write chunk ${liveIds.keyHex(entry)} from pack ${packFileName(candidate.pack.name)}`
                  );
                }
              }
            }

            const oldIndexNames = [
              ...new Set(effectiveCandidates.flatMap((candidate) => candidate.indexNames)),
            ];
            signal?.throwIfAborted();
            await store.deleteIndexes(oldIndexNames, signal);
            signal?.throwIfAborted();
            await store.deletePacks(
              effectiveCandidates.map((candidate) => candidate.pack.name),
              signal
            );

            let retiredDeadBytes = 0;
            for (const candidate of effectiveCandidates) {
              retiredDeadBytes += candidate.pack.size - candidate.liveBytes;
            }
            result.livePacks =
              result.livePacks - effectiveCandidates.length + uploaded.length;
            result.deadBytes -= retiredDeadBytes;
            result.repackedPacks += effectiveCandidates.length;
            result.repackWrittenPacks += uploaded.length;
            result.repackedBytes += uploaded.reduce(
              (sum, sealed) => sum + sealed.packSize,
              0
            );
          }
        }
      }
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      repackNotes.push(
        `Repack failed in ${store.label}: ${describeError(error)}`
      );
    } finally {
      if (stagingDir) {
        const dir = stagingDir;
        stagingDir = null;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (repackNotes.length > 0) {
      result.repackSkippedReason = repackNotes.join('; ');
    }
  }

  return result;
}
