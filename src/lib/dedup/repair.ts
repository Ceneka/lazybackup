/**
 * Repair a damaged chunk store: verify candidates again, salvage healthy
 * chunks into fresh packs, and retire damaged packs/indexes without ever
 * deleting a pack.
 *
 * Safety order:
 *   1. Build the set of chunks that have a healthy location elsewhere.
 *   2. Re-check candidate packs (healthy ones stay untouched).
 *   3. Check every chunk of damaged packs; copy healthy chunks with no other
 *      healthy location into new packs (staged locally).
 *   4. Upload every new pack first, then its index.
 *   5. Only then delete the damaged indexes (packs stay as orphans for GC).
 *   6. Re-read candidate indexes twice; delete the ones still bad (except
 *      encrypted indexes that only need a missing vault key).
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { assertAgeRecipient } from '@/lib/crypto/age';
import { verifyStoredChunk } from './chunk-verify';
import { ChunkTable } from './chunk-table';
import { mapWithConcurrency } from './concurrency';
import type { GcRecipientsProvider } from './gc';
import { readIndexDecoded } from './index-cache';
import { MAX_STORED_CHUNK_BYTES } from './manifest';
import { MAX_INDEX_BYTES, MAX_PACK_BYTES, PACK_TARGET_BYTES } from './pack-index';
import {
  assertSafeIndexName,
  assertPackId,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
  type ChunkIndex,
} from './pack-index';
import {
  buildPackIndex,
  createPackBuilder,
  shouldSealPack,
  type PackBuilder,
  type SealedPack,
} from './pack-builder';
import {
  isChunkMissingError,
  type ChunkStore,
  type StoreObjectInfo,
} from './store';
import type { VerifyChunkStoreOptions } from './verify';

const INDEX_READ_CONCURRENCY = 8;
const FLAG_PLAIN = 1;
const FLAG_ENCRYPTED = 2;

export type RepairChunkStoreOptions = {
  store: ChunkStore;
  /** Age identities for decrypting `.idx.age` indexes and encrypted chunk blobs. */
  identities?: VerifyChunkStoreOptions['identities'];
  /** Age recipients for re-encrypting indexes of salvaged encrypted packs. */
  recipients?: GcRecipientsProvider;
  /** Candidate damaged pack ids, from a verify result. */
  packIds: readonly string[];
  /** Candidate damaged index names, from a verify result. */
  indexNames: readonly string[];
  /** Target size for new packs written by repair (default PACK_TARGET_BYTES). */
  packTargetBytes?: number;
  signal?: AbortSignal;
  onLog?: (line: string) => void;
};

export type RepairChunkStoreResult = {
  checkedPacks: number;
  /** Candidate packs that turned out fine now: untouched. */
  healthyPacks: string[];
  /** Damaged packs: their indexes were removed (the pack itself is kept). */
  retiredPacks: string[];
  retiredIndexes: string[];
  /** Healthy chunks copied out of damaged packs into new packs. */
  salvagedChunks: number;
  writtenPacks: number;
  /** Chunk entries of damaged packs with no healthy copy anywhere. */
  lostChunks: number;
  /** Objects that could not be repaired, left untouched. */
  skipped: Array<{ object: string; reason: string }>;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isNoIdentityMatchedError(error: unknown): boolean {
  return /no identity matched/i.test(describeError(error));
}

function isLocalEioError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'EIO'
  );
}

async function decryptAgeBytes(
  bytes: Uint8Array,
  identities: readonly string[]
): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

class RepairIdentityUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairIdentityUnavailableError';
  }
}

class RepairNoIdentityMatchedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairNoIdentityMatchedError';
  }
}

class RepairPackSizeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairPackSizeMismatchError';
  }
}

class RepairIndexDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepairIndexDecodeError';
  }
}

type IndexAttempt =
  | { ok: true; index: ChunkIndex }
  | {
      ok: false;
      kind:
        | 'missing'
        | 'read-error'
        | 'no-identity'
        | 'identity-unavailable'
        | 'pack-size-mismatch'
        | 'decode';
      reason: string;
    };

type PackReadResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: 'missing' | 'eio' | 'read-error'; reason: string };

type DamagedCandidate = {
  pack: StoreObjectInfo;
  indexNames: string[];
};

export async function repairChunkStore(
  options: RepairChunkStoreOptions
): Promise<RepairChunkStoreResult> {
  const { store, signal } = options;
  const onLog = options.onLog ?? (() => {});
  signal?.throwIfAborted();

  const packTargetBytes = options.packTargetBytes ?? PACK_TARGET_BYTES;
  if (!Number.isInteger(packTargetBytes) || packTargetBytes < 1) {
    throw new Error('packTargetBytes must be a positive integer');
  }
  const maxPackTarget = MAX_PACK_BYTES - MAX_STORED_CHUNK_BYTES;
  if (packTargetBytes > maxPackTarget) {
    throw new Error(`packTargetBytes must be at most ${maxPackTarget}`);
  }

  const candidatePackIds = new Set<string>();
  for (const packId of options.packIds) {
    candidatePackIds.add(assertPackId(packId));
  }
  const candidateIndexNames = new Set<string>();
  for (const name of options.indexNames) {
    candidateIndexNames.add(assertSafeIndexName(name));
  }

  const [packs, indexInfos] = await Promise.all([
    store.listPacks(signal),
    store.listIndexes(signal),
  ]);
  signal?.throwIfAborted();

  const packById = new Map(packs.map((pack) => [pack.name, pack]));
  const sortedIndexInfos = indexInfos
    .filter((info) => isSafeIndexName(info.name))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const indexNamesByPack = new Map<string, string[]>();
  for (const info of sortedIndexInfos) {
    const packId = packIdFromIndexName(info.name)!;
    const list = indexNamesByPack.get(packId) ?? [];
    list.push(info.name);
    indexNamesByPack.set(packId, list);
  }

  // --- Identity resolution (lazy, shared by all steps). ---
  let identitiesPromise: Promise<void> | null = null;
  let identitiesValue: string[] | null = null;
  let identitiesResolutionError: string | null = null;
  const resolveIdentitiesOnce = (): Promise<void> => {
    if (!identitiesPromise) {
      identitiesPromise = (async () => {
        try {
          if (typeof options.identities === 'function') {
            identitiesValue = (await options.identities()) ?? null;
          } else {
            identitiesValue = options.identities ?? null;
          }
        } catch (error) {
          if (signal?.aborted) throw abortError(signal);
          identitiesResolutionError = describeError(error);
          identitiesValue = null;
        }
      })();
    }
    return identitiesPromise;
  };
  const requireIdentities = async (): Promise<string[]> => {
    await resolveIdentitiesOnce();
    if (identitiesResolutionError) {
      throw new Error(
        `Failed to resolve age identities to repair chunk store ${store.label}: ${identitiesResolutionError}`
      );
    }
    if (!identitiesValue || identitiesValue.length === 0) {
      throw new Error(
        `Encrypted chunk data in ${store.label} requires age identities to repair`
      );
    }
    return identitiesValue;
  };
  const tryIdentities = async (): Promise<
    { ok: true; ids: string[] } | { ok: false; reason: string }
  > => {
    await resolveIdentitiesOnce();
    if (identitiesResolutionError) {
      return {
        ok: false,
        reason: `Failed to resolve age identities: ${identitiesResolutionError}`,
      };
    }
    if (!identitiesValue || identitiesValue.length === 0) {
      return {
        ok: false,
        reason: `age identities are required for encrypted chunk data in ${store.label}; add the matching age key to the vault`,
      };
    }
    return { ok: true, ids: identitiesValue };
  };

  const decodeIndexBytes = async (
    name: string,
    packId: string,
    encrypted: boolean,
    packSize: number | null,
    raw: Uint8Array
  ): Promise<ChunkIndex> => {
    try {
      let bytes: Uint8Array = raw;
      if (encrypted) {
        if (!identitiesValue || identitiesValue.length === 0) {
          throw new RepairIdentityUnavailableError(
            'age identities are required to decrypt this index'
          );
        }
        try {
          bytes = await decryptAgeBytes(bytes, identitiesValue);
        } catch (error) {
          if (isNoIdentityMatchedError(error)) {
            throw new RepairNoIdentityMatchedError(describeError(error));
          }
          throw new RepairIndexDecodeError(describeError(error));
        }
        if (bytes.byteLength > MAX_INDEX_BYTES) {
          throw new RepairIndexDecodeError(
            `Chunk index ${name} exceeds maximum size of ${MAX_INDEX_BYTES} bytes`
          );
        }
      }
      let parsed: ChunkIndex;
      try {
        parsed = parseChunkIndex(bytes, {
          packId,
          encryption: encrypted ? 'age' : 'none',
        });
      } catch (error) {
        throw new RepairIndexDecodeError(describeError(error));
      }
      if (packSize !== null && parsed.packSize !== packSize) {
        throw new RepairPackSizeMismatchError(
          `packSize ${parsed.packSize} does not match pack size ${packSize}`
        );
      }
      return parsed;
    } catch (error) {
      if (
        error instanceof RepairIdentityUnavailableError ||
        error instanceof RepairNoIdentityMatchedError ||
        error instanceof RepairPackSizeMismatchError ||
        error instanceof RepairIndexDecodeError
      ) {
        throw error;
      }
      throw new RepairIndexDecodeError(describeError(error));
    }
  };

  const attemptIndex = async (
    name: string,
    encrypted: boolean,
    packId: string,
    packSize: number | null
  ): Promise<IndexAttempt> => {
    try {
      const index = await readIndexDecoded(
        store,
        name,
        (raw) => decodeIndexBytes(name, packId, encrypted, packSize, raw),
        signal
      );
      return { ok: true, index };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (error instanceof RepairPackSizeMismatchError) {
        return { ok: false, kind: 'pack-size-mismatch', reason: error.message };
      }
      if (error instanceof RepairIdentityUnavailableError) {
        return { ok: false, kind: 'identity-unavailable', reason: error.message };
      }
      if (error instanceof RepairNoIdentityMatchedError) {
        return { ok: false, kind: 'no-identity', reason: error.message };
      }
      if (error instanceof RepairIndexDecodeError) {
        return { ok: false, kind: 'decode', reason: error.message };
      }
      if (isChunkMissingError(error)) {
        return { ok: false, kind: 'missing', reason: describeError(error) };
      }
      return { ok: false, kind: 'read-error', reason: describeError(error) };
    }
  };

  const healthy = new ChunkTable({ u8Columns: 1 });
  const markHealthy = (id: string, encrypted: boolean): void => {
    const slot = healthy.insertHex(id);
    const flag = encrypted ? FLAG_ENCRYPTED : FLAG_PLAIN;
    if ((healthy.getU8(0, slot) & flag) === 0) {
      healthy.setU8(0, slot, healthy.getU8(0, slot) | flag);
    }
  };
  const hasHealthy = (id: string, encrypted: boolean): boolean => {
    const slot = healthy.findHex(id);
    if (slot < 0) return false;
    const flag = encrypted ? FLAG_ENCRYPTED : FLAG_PLAIN;
    return (healthy.getU8(0, slot) & flag) !== 0;
  };

  const skipped: Array<{ object: string; reason: string }> = [];
  const skippedPackIds = new Set<string>();

  // --- Step 1: healthy locations from every index of non-candidate packs. ---
  const nonCandidateIndexes = sortedIndexInfos
    .map((info) => ({
      info,
      packId: packIdFromIndexName(info.name)!,
      encrypted: isEncryptedIndexName(info.name),
    }))
    .filter((entry) => !candidatePackIds.has(entry.packId));
  const step1Skips = await mapWithConcurrency(
    nonCandidateIndexes,
    INDEX_READ_CONCURRENCY,
    async (entry): Promise<{ object: string; reason: string } | null> => {
      signal?.throwIfAborted();
      const { info, packId, encrypted } = entry;
      const pack = packById.get(packId);
      if (!pack) return null;
      const isCandidateIndex = candidateIndexNames.has(info.name);
      if (encrypted) {
        if (isCandidateIndex) {
          const ids = await tryIdentities();
          if (!ids.ok) return null; // Reported/skipped by step 6.
        } else {
          await requireIdentities();
        }
      }
      const attempt = await attemptIndex(info.name, encrypted, packId, pack.size);
      if (!attempt.ok) {
        if (
          attempt.kind === 'no-identity' ||
          attempt.kind === 'identity-unavailable'
        ) {
          if (isCandidateIndex) return null; // Reported/skipped by step 6.
          throw new Error(
            `Cannot parse encrypted chunk index ${info.name} in ${store.label}: ${attempt.reason}; add the missing age key to the vault`
          );
        }
        if (isCandidateIndex) {
          // Step 6 re-reads candidate indexes and decides whether to delete or skip them.
          return null;
        }
        return {
          object: info.name,
          reason: `Could not read non-candidate chunk index: ${attempt.reason}`,
        };
      }
      for (const [id] of attempt.index.chunks)
        markHealthy(id, encrypted);
      return null;
    }
  );
  for (const entry of step1Skips) {
    if (entry) skipped.push(entry);
  }

  // --- Step 2: re-read and re-check every candidate pack. ---
  const healthyPacks: string[] = [];
  const damagedCandidates: DamagedCandidate[] = [];
  let checkedPacks = 0;

  const readWholePack = async (pack: StoreObjectInfo): Promise<PackReadResult> => {
    try {
      const ranges = await store.readPackRanges(
        pack.name,
        [{ offset: 0, length: pack.size }],
        signal
      );
      if (ranges.length !== 1 || ranges[0]!.byteLength !== pack.size) {
        throw new Error(
          `expected exactly ${pack.size} bytes, got ${ranges.length === 1 ? ranges[0]!.byteLength : `${ranges.length} ranges`}`
        );
      }
      return { ok: true, bytes: ranges[0]! };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (isLocalEioError(error)) {
        return { ok: false, kind: 'eio', reason: describeError(error) };
      }
      if (isChunkMissingError(error)) {
        return { ok: false, kind: 'missing', reason: describeError(error) };
      }
      return { ok: false, kind: 'read-error', reason: describeError(error) };
    }
  };

  const sortedCandidatePackIds = [...candidatePackIds].sort();
  for (const packId of sortedCandidatePackIds) {
    signal?.throwIfAborted();
    const pack = packById.get(packId);
    if (!pack) continue; // Missing pack: nothing to do.
    checkedPacks += 1;
    const indexNames = (indexNamesByPack.get(packId) ?? []).slice();
    const firstRead = await readWholePack(pack);
    if (!firstRead.ok) {
      if (firstRead.kind === 'missing') continue;
      if (firstRead.kind === 'eio') {
        damagedCandidates.push({ pack, indexNames });
        continue;
      }
      skipped.push({
        object: packId,
        reason: `Failed to read pack ${packId}.pack in ${store.label}: ${firstRead.reason}`,
      });
      skippedPackIds.add(packId);
      continue;
    }
    let bytes = firstRead.bytes;
    if (sha256Hex(bytes) !== pack.name) {
      const secondRead = await readWholePack(pack);
      if (!secondRead.ok) {
        if (secondRead.kind === 'missing') continue;
        if (secondRead.kind === 'eio') {
          damagedCandidates.push({ pack, indexNames });
          continue;
        }
        skipped.push({
          object: packId,
          reason: `Failed to re-read pack ${packId}.pack in ${store.label}: ${secondRead.reason}`,
        });
        skippedPackIds.add(packId);
        continue;
      }
      const secondSha = sha256Hex(secondRead.bytes);
      if (secondSha !== pack.name) {
        damagedCandidates.push({ pack, indexNames });
        continue;
      }
      // A transient read flake: the second read is the healthy pack.
      bytes = secondRead.bytes;
    }

    // Pack bytes hash to its id. Check every index and chunk blob so a
    // swapped/corrupt index is still caught.
    const parsedIndexes: Array<{ encrypted: boolean; index: ChunkIndex }> = [];
    let skippedReason: string | null = null;
    let damaged = false;
    for (const indexName of indexNames) {
      signal?.throwIfAborted();
      const encrypted = isEncryptedIndexName(indexName);
      if (encrypted) {
        const ids = await tryIdentities();
        if (!ids.ok) {
          skippedReason = ids.reason;
          break;
        }
      }
      const attempt = await attemptIndex(indexName, encrypted, packId, pack.size);
      if (!attempt.ok) {
        if (
          attempt.kind === 'no-identity' ||
          attempt.kind === 'identity-unavailable'
        ) {
          skippedReason = `${attempt.reason}; add the missing age key to the vault`;
          break;
        }
        if (attempt.kind === 'pack-size-mismatch') {
          damaged = true;
          break;
        }
        skippedReason = `Could not verify chunk index ${indexName} of pack ${packId}.pack: ${attempt.reason}`;
        break;
      }
      parsedIndexes.push({ encrypted, index: attempt.index });
    }
    if (skippedReason) {
      skipped.push({ object: packId, reason: skippedReason });
      skippedPackIds.add(packId);
      continue;
    }
    if (damaged) {
      damagedCandidates.push({ pack, indexNames });
      continue;
    }
    let corrupt = false;
    for (const { encrypted, index } of parsedIndexes) {
      for (const [id, offset, length] of index.chunks) {
        signal?.throwIfAborted();
        const blob = bytes.subarray(offset, offset + length);
        if (blob.byteLength !== length) {
          corrupt = true;
          break;
        }
        const check = await verifyStoredChunk(id, blob, {
          encrypted,
          identities: identitiesValue ?? undefined,
        });
        if (!check.ok) {
          corrupt = true;
          break;
        }
      }
      if (corrupt) break;
    }
    if (corrupt) {
      damagedCandidates.push({ pack, indexNames });
      continue;
    }
    healthyPacks.push(packId);
    for (const { encrypted, index } of parsedIndexes) {
      for (const [id] of index.chunks) markHealthy(id, encrypted);
    }
  }

  // --- Recipients for encrypted damaged packs (missing -> skip, not retire). ---
  const parseRecipients = async (): Promise<{ recipients: string[] } | { error: string }> => {
    try {
      let recipients: string[] | null | undefined;
      if (typeof options.recipients === 'function') {
        recipients = await options.recipients();
      } else {
        recipients = options.recipients;
      }
      if (!recipients || recipients.length === 0) {
        return {
          error: `Age recipients are required to repair encrypted chunk packs in ${store.label}`,
        };
      }
      for (const recipient of recipients) assertAgeRecipient(recipient);
      return { recipients };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      return {
        error: `Failed to resolve age recipients for repairing encrypted chunk packs in ${store.label}: ${describeError(error)}`,
      };
    }
  };
  const anyEncryptedDamaged = damagedCandidates.some((candidate) =>
    candidate.indexNames.some((name) => isEncryptedIndexName(name))
  );
  let recipientsState: { recipients: string[] } | { error: string } | null = null;
  if (anyEncryptedDamaged) recipientsState = await parseRecipients();

  // --- Step 3/4: salvage healthy chunks of damaged packs into staged packs. ---
  let stagingDir: string | null = null;
  let packFileCounter = 0;
  const stagedPacks: Array<{ sealed: SealedPack; encrypted: boolean; recipients: string[] }> =
    [];
  const builderStates = new Map<
    boolean,
    { builder: PackBuilder; encrypted: boolean; recipients: string[] }
  >();
  const lostCandidates = new ChunkTable({ u32Columns: [0, 0] });
  const committedDamaged: Array<{ packId: string; indexNames: string[] }> = [];
  let salvagedChunks = 0;
  let lostChunks = 0;

  const ensureStagingDir = async (): Promise<string> => {
    if (!stagingDir) {
      stagingDir = await fs.mkdtemp(path.join(tmpdir(), 'lazybackup-dedup-repair-'));
      await fs.chmod(stagingDir, 0o700);
    }
    return stagingDir;
  };

  const sealBuilder = async (encrypted: boolean): Promise<void> => {
    const state = builderStates.get(encrypted);
    if (!state) return;
    builderStates.delete(encrypted);
    if (state.builder.entryCount === 0) {
      await state.builder.abort();
      return;
    }
    const sealed = await state.builder.seal();
    stagedPacks.push({ sealed, encrypted: state.encrypted, recipients: state.recipients });
  };

  const appendSalvaged = async (
    id: string,
    bytes: Uint8Array,
    encrypted: boolean,
    recipients: string[]
  ): Promise<void> => {
    signal?.throwIfAborted();
    let state = builderStates.get(encrypted);
    if (!state) {
      const dir = await ensureStagingDir();
      const fileName = `repair-${packFileCounter}.tmp`;
      packFileCounter += 1;
      const builder = await createPackBuilder(dir, fileName);
      state = { builder, encrypted, recipients };
      builderStates.set(encrypted, state);
    }
    await state.builder.append(id, bytes);
    if (shouldSealPack(state.builder, packTargetBytes)) {
      await sealBuilder(encrypted);
    }
  };

  try {
    for (const candidate of damagedCandidates) {
      signal?.throwIfAborted();
      const { pack, indexNames } = candidate;
      if (indexNames.length === 0) {
        skipped.push({
          object: pack.name,
          reason: 'Damaged pack has no index; nothing to retire (GC sweeps orphan packs later)',
        });
        skippedPackIds.add(pack.name);
        continue;
      }
      const encryptedPack = indexNames.some((name) => isEncryptedIndexName(name));

      // Parse all indexes before touching builder state (and before deciding
      // about recipients, so a missing identity reads as a key problem).
      const parsedIndexes: Array<{ encrypted: boolean; index: ChunkIndex }> = [];
      let packSkipReason: string | null = null;
      for (const indexName of indexNames) {
        signal?.throwIfAborted();
        const encrypted = isEncryptedIndexName(indexName);
        if (encrypted) {
          const ids = await tryIdentities();
          if (!ids.ok) {
            packSkipReason = `${ids.reason}`;
            break;
          }
        }
        const readIndex = (): Promise<ChunkIndex> =>
          readIndexDecoded(
            store,
            indexName,
            (raw) => decodeIndexBytes(indexName, pack.name, encrypted, null, raw),
            signal
          );
        try {
          // Read twice before giving up on an index: dropping it unread would
          // lose the healthy chunks of this pack.
          const index = await readIndex().catch((error) => {
            if (signal?.aborted || !(error instanceof RepairIndexDecodeError)) throw error;
            return readIndex();
          });
          parsedIndexes.push({ encrypted, index });
        } catch (error) {
          if (signal?.aborted) throw abortError(signal);
          if (
            error instanceof RepairIdentityUnavailableError ||
            error instanceof RepairNoIdentityMatchedError
          ) {
            packSkipReason = `${describeError(error)}; add the missing age key to the vault`;
            break;
          }
          if (error instanceof RepairIndexDecodeError) {
            onLog(
              `Skipping unreadable chunk index ${indexName} of damaged pack ${pack.name}.pack: ${describeError(error)}`
            );
            continue;
          }
          if (isChunkMissingError(error)) {
            packSkipReason = `Chunk index ${indexName} of damaged pack ${pack.name}.pack is missing`;
            break;
          }
          packSkipReason = `Failed to read chunk index ${indexName} of damaged pack ${pack.name}.pack: ${describeError(error)}`;
          break;
        }
      }
      if (packSkipReason) {
        skipped.push({ object: pack.name, reason: packSkipReason });
        skippedPackIds.add(pack.name);
        continue;
      }
      if (encryptedPack) {
        if (!recipientsState || 'error' in recipientsState) {
          skipped.push({
            object: pack.name,
            reason:
              recipientsState && 'error' in recipientsState
                ? recipientsState.error
                : `Age recipients are required to repair encrypted chunk packs in ${store.label}`,
          });
          skippedPackIds.add(pack.name);
          continue;
        }
      }
      const packRecipients =
        encryptedPack && recipientsState && 'recipients' in recipientsState
          ? recipientsState.recipients
          : [];

      // Read the pack bytes once; on local EIO read chunk by chunk.
      let packBytes: Uint8Array | null = null;
      let readChunkByChunk = false;
      if (parsedIndexes.length > 0) {
        const read = await readWholePack(pack);
        if (read.ok) {
          packBytes = read.bytes;
        } else if (read.kind === 'eio') {
          readChunkByChunk = true;
        } else if (read.kind === 'missing') {
          packSkipReason = `Pack ${pack.name}.pack disappeared while it was being repaired`;
        } else {
          packSkipReason = `Failed to read pack ${pack.name}.pack in ${store.label}: ${read.reason}`;
        }
      }
      if (packSkipReason) {
        skipped.push({ object: pack.name, reason: packSkipReason });
        skippedPackIds.add(pack.name);
        continue;
      }

      const healthyItems: Array<{
        id: string;
        blob: Uint8Array;
        encrypted: boolean;
      }> = [];
      const badItems: Array<{ id: string; encrypted: boolean }> = [];
      let readErrorReason: string | null = null;
      for (const { encrypted, index } of parsedIndexes) {
        for (const [id, offset, length] of index.chunks) {
          signal?.throwIfAborted();
          let blob: Uint8Array | null = null;
          if (readChunkByChunk) {
            if (offset + length > pack.size) {
              badItems.push({ id, encrypted });
              continue;
            }
            try {
              const ranges = await store.readPackRanges(
                pack.name,
                [{ offset, length }],
                signal
              );
              if (ranges.length !== 1 || ranges[0]!.byteLength !== length) {
                badItems.push({ id, encrypted });
                continue;
              }
              blob = ranges[0]!;
            } catch (error) {
              if (signal?.aborted) throw abortError(signal);
              if (isLocalEioError(error)) {
                badItems.push({ id, encrypted });
                continue;
              }
              readErrorReason = isChunkMissingError(error)
                ? `Pack ${pack.name}.pack disappeared while it was being repaired`
                : `Failed to read chunk ${id} from pack ${pack.name}.pack in ${store.label}: ${describeError(error)}`;
              break;
            }
          } else {
            if (!packBytes || offset + length > packBytes.byteLength) {
              badItems.push({ id, encrypted });
              continue;
            }
            const slice = packBytes.subarray(offset, offset + length);
            if (slice.byteLength !== length) {
              badItems.push({ id, encrypted });
              continue;
            }
            blob = slice;
          }
          const check = await verifyStoredChunk(id, blob, {
            encrypted,
            identities: identitiesValue ?? undefined,
          });
          if (check.ok) healthyItems.push({ id, blob, encrypted });
          else badItems.push({ id, encrypted });
        }
        if (readErrorReason) break;
      }
      if (readErrorReason) {
        skipped.push({ object: pack.name, reason: readErrorReason });
        skippedPackIds.add(pack.name);
        continue;
      }

      // Commit this damaged pack: copy healthy chunks without another healthy
      // location, then mark its ids retired (indexes deleted after uploads).
      for (const item of healthyItems) {
        if (!hasHealthy(item.id, item.encrypted)) {
          await appendSalvaged(
            item.id,
            item.blob,
            item.encrypted,
            item.encrypted ? packRecipients : []
          );
          salvagedChunks += 1;
        }
        markHealthy(item.id, item.encrypted);
      }
      for (const item of badItems) {
        if (hasHealthy(item.id, item.encrypted)) continue;
        const slot = lostCandidates.insertHex(item.id);
        const column = item.encrypted ? 1 : 0;
        lostCandidates.setU32(column, slot, lostCandidates.getU32(column, slot) + 1);
      }
      committedDamaged.push({ packId: pack.name, indexNames });
    }

    for (const encrypted of [false, true]) {
      if (builderStates.has(encrypted)) await sealBuilder(encrypted);
    }

    // Build all new indexes before uploading anything.
    const uploads: Array<{
      staged: { sealed: SealedPack; encrypted: boolean; recipients: string[] };
      indexName: string;
      indexBytes: Uint8Array;
    }> = [];
    for (const staged of stagedPacks) {
      signal?.throwIfAborted();
      const built = await buildPackIndex(
        staged.sealed,
        staged.encrypted,
        staged.encrypted ? staged.recipients : []
      );
      uploads.push({ staged, indexName: built.name, indexBytes: built.bytes });
    }

    // Step 4: upload every new pack first, then every new index.
    for (const upload of uploads) {
      signal?.throwIfAborted();
      await store.putPack(
        upload.staged.sealed.packId,
        upload.staged.sealed.filePath,
        signal
      );
    }
    for (const upload of uploads) {
      signal?.throwIfAborted();
      await store.putIndex(upload.indexName, upload.indexBytes, signal);
    }
    const writtenPacks = uploads.length;
    const newIndexNames = new Set(uploads.map((upload) => upload.indexName));

    // --- Step 5/6: decide and apply index deletions (after uploads). ---
    const deleteIndexNames = new Set<string>();
    const committedPackIds = new Set(committedDamaged.map((item) => item.packId));
    for (const item of committedDamaged) {
      for (const name of item.indexNames) {
        if (!newIndexNames.has(name)) deleteIndexNames.add(name);
      }
    }

    for (const name of [...candidateIndexNames].sort()) {
      signal?.throwIfAborted();
      const packId = packIdFromIndexName(name)!;
      if (newIndexNames.has(name)) continue;
      if (committedPackIds.has(packId)) continue;
      if (skippedPackIds.has(packId)) continue;
      const pack = packById.get(packId);
      const encrypted = isEncryptedIndexName(name);
      if (encrypted) await resolveIdentitiesOnce();
      const first = await attemptIndex(name, encrypted, packId, pack?.size ?? null);
      if (first.ok) continue;
      if (
        first.kind === 'no-identity' ||
        first.kind === 'identity-unavailable'
      ) {
        skipped.push({
          object: name,
          reason: `Encrypted chunk index ${name} needs a missing age identity (${first.reason}); add the key to the vault`,
        });
        continue;
      }
      if (first.kind === 'missing') continue;
      const second = await attemptIndex(name, encrypted, packId, pack?.size ?? null);
      if (second.ok) continue;
      if (
        second.kind === 'no-identity' ||
        second.kind === 'identity-unavailable'
      ) {
        skipped.push({
          object: name,
          reason: `Encrypted chunk index ${name} needs a missing age identity (${second.reason}); add the key to the vault`,
        });
        continue;
      }
      const decodedFailure = (attempt: Extract<IndexAttempt, { ok: false }>): boolean =>
        attempt.kind === 'decode' || attempt.kind === 'pack-size-mismatch';
      if (decodedFailure(first) && decodedFailure(second)) {
        deleteIndexNames.add(name);
        continue;
      }
      if (second.kind === 'missing') continue;
      skipped.push({
        object: name,
        reason: `Could not confirm chunk index damage (${second.reason}); left untouched`,
      });
    }

    const deleteList = [...deleteIndexNames].sort();
    if (deleteList.length > 0) {
      signal?.throwIfAborted();
      await store.deleteIndexes(deleteList, signal);
    }

    const retiredPacks = committedDamaged
      .filter((item) =>
        item.indexNames.some(
          (name) => deleteIndexNames.has(name) || newIndexNames.has(name)
        )
      )
      .map((item) => item.packId)
      .sort();
    for (let slot = 0; slot < lostCandidates.size; slot += 1) {
      const id = lostCandidates.keyHex(slot);
      const plainCount = lostCandidates.getU32(0, slot);
      const encryptedCount = lostCandidates.getU32(1, slot);
      if (plainCount > 0 && !hasHealthy(id, false)) lostChunks += plainCount;
      if (encryptedCount > 0 && !hasHealthy(id, true)) lostChunks += encryptedCount;
    }

    skipped.sort(
      (a, b) => a.object.localeCompare(b.object) || a.reason.localeCompare(b.reason)
    );
    healthyPacks.sort();
    return {
      checkedPacks,
      healthyPacks,
      retiredPacks,
      retiredIndexes: deleteList,
      salvagedChunks,
      writtenPacks,
      lostChunks,
      skipped,
    };
  } finally {
    for (const state of builderStates.values()) {
      await state.builder.abort().catch(() => {});
    }
    builderStates.clear();
    if (stagingDir) {
      const dir = stagingDir;
      stagingDir = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
