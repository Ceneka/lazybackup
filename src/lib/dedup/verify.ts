/**
 * Read-only integrity verification of a chunk store.
 *
 * Quick check (default): lists manifests, packs and indexes; parses every
 * manifest and every pack index (decrypting `.idx.age`); checks that indexes
 * match their pack size and that every chunk referenced by a manifest resolves
 * to a usable pack location. It reads metadata and indexes only, never pack
 * data — like `restic check` without `--read-data`.
 *
 * Deep check (`readData: true`): additionally reads every pack once and
 * verifies `sha256(pack bytes) == packId`, then decodes every chunk blob its
 * indexes describe: unencrypted blobs must decompress and match the plaintext
 * SHA-256 chunk id; encrypted blobs must decrypt (age AEAD) and decompress to a
 * valid gzip member. Combined with a manifest hash checked against the run
 * history (`expectedManifests`), this detects bit rot, truncation, swapped
 * blobs, corrupted indexes and tampered manifests before a restore is needed.
 *
 * Verification never deletes or rewrites anything (the remote index/manifest
 * caches may self-heal as usual). Orphan packs/indexes and unreferenced packs
 * are reported as warnings; missing/corrupt live data is an error.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { verifyStoredChunk } from './chunk-verify';
import { ChunkTable, NO_VALUE, createParseGarbageHint } from './chunk-table';
import { mapWithConcurrency } from './concurrency';
import { readIndexDecoded } from './index-cache';
import {
  MAX_MANIFEST_BYTES,
  manifestStoreResolvesToStore,
  parseChunkManifest,
  parseSealedChunkMetadata,
} from './manifest';
import {
  MAX_INDEX_BYTES,
  MAX_PACK_BYTES,
  isEncryptedIndexName,
  isSafeIndexName,
  packIdFromIndexName,
  parseChunkIndex,
  type ChunkIndex,
} from './pack-index';
import {
  isChunkMissingError,
  type ChunkStore,
  type StoreObjectInfo,
} from './store';

const INDEX_READ_CONCURRENCY = 8;
const PACK_READ_CONCURRENCY = 2;
const MAX_ISSUE_EXAMPLES = 5;
const MAX_DAMAGE_LIST = 20_000;

export type DedupVerifyIssueCode =
  | 'identities-missing'
  | 'manifest-unreadable'
  | 'manifest-invalid'
  | 'manifest-store-mismatch'
  | 'manifest-hash-mismatch'
  | 'manifest-missing'
  | 'index-invalid'
  | 'chunk-missing'
  | 'pack-unreadable'
  | 'pack-oversized'
  | 'pack-corrupt'
  | 'chunk-corrupt'
  | 'orphan-pack'
  | 'orphan-index'
  | 'unreferenced-pack'
  | 'peer-not-delivered'
  | 'peer-read-error'
  | 'peer-pack-missing'
  | 'peer-pack-corrupt'
  | 'peer-pack-size-mismatch'
  | 'peer-index-missing'
  | 'peer-index-corrupt'
  | 'peer-index-size-mismatch'
  | 'peer-manifest-missing'
  | 'peer-manifest-corrupt'
  | 'peer-manifest-size-mismatch';

export type DedupVerifyIssue = {
  severity: 'error' | 'warning';
  code: DedupVerifyIssueCode;
  message: string;
  /** Rel manifest path, index name or pack id the issue is about, when applicable. */
  object?: string;
  /** Number of affected items when one issue summarizes several. */
  count?: number;
  /** Up to a few example chunk ids / object names. */
  examples?: string[];
};

export type DedupVerifyProgress = {
  phase: 'metadata' | 'data';
  packsDone: number;
  packsTotal: number;
  bytesDone: number;
  bytesTotal: number;
};

export type VerifyChunkStoreOptions = {
  store: ChunkStore;
  /**
   * Age identities for decrypting `.idx.age` indexes and encrypted chunk
   * blobs. Resolved lazily only when an encrypted index exists.
   */
  identities?:
    | string[]
    | (() => Promise<string[] | null | undefined> | string[] | null | undefined);
  /** Read every pack once and verify its hash and every chunk blob. */
  readData?: boolean;
  /**
   * Pack ids whose bytes are read even when `readData` is off: packs an earlier
   * check found damaged. Listings cannot tell a corrupt pack of the right size
   * from a healthy one, so without this a quick check would report them as fine.
   */
  recheckPacks?: readonly string[];
  /**
   * Manifests expected to exist at the destination (rel path → sha256), e.g.
   * from the run history (`artifactSha256`). Missing or mismatched manifests
   * are errors; other manifests present at the destination are still verified.
   */
  expectedManifests?: ReadonlyMap<string, string> | Record<string, string>;
  signal?: AbortSignal;
  /** Concurrent pack reads during a deep check (default 2). */
  concurrency?: number;
  /** Progress callback (metadata = indexes scanned, data = packs read). */
  onProgress?: (progress: DedupVerifyProgress) => void;
};

export type DedupVerifyDamage = {
  /** Sorted ids of packs confirmed damaged, or whose listed size != index packSize. */
  packs: string[];
  /** Index names read OK twice but unparsable/undecryptable for a reason other than "no identity matched". */
  indexes: string[];
  /** True when the lists above were capped at 20_000 entries. */
  truncated: boolean;
  /** Manifests that are not restorable as the store stands right now. */
  manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
};

export type DedupVerifyResult = {
  ok: boolean;
  readData: boolean;
  label: string;
  manifests: {
    count: number;
    /** Total chunk references across all manifests (with duplicates). */
    references: number;
  };
  indexes: {
    count: number;
  };
  packs: {
    count: number;
    bytes: number;
    /** Packs with no index at all (swept by GC after the grace period). */
    orphans: number;
  };
  chunks: {
    /** Unique chunk ids referenced by manifests. */
    live: number;
    missing: number;
  };
  issues: DedupVerifyIssue[];
  errorCount: number;
  warningCount: number;
  damage: DedupVerifyDamage;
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

async function decryptAgeBytes(
  bytes: Uint8Array,
  identities: string[]
): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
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

class IdentitiesUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IdentitiesUnavailableError';
  }
}

class NoIdentityMatchedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoIdentityMatchedError';
  }
}

class PackSizeMismatchError extends Error {
  readonly packId: string;
  constructor(packId: string, message: string) {
    super(message);
    this.name = 'PackSizeMismatchError';
    this.packId = packId;
  }
}

class IndexDecodeFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexDecodeFailureError';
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
      packId?: string;
    };

function normalizeExpected(
  expected: VerifyChunkStoreOptions['expectedManifests']
): Map<string, string> {
  const map = new Map<string, string>();
  if (!expected) return map;
  if (expected instanceof Map) {
    for (const [key, value] of expected) map.set(key, value.trim().toLowerCase());
    return map;
  }
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'string') map.set(key, value.trim().toLowerCase());
  }
  return map;
}

function examplesOf(items: Iterable<string>): string[] {
  const out: string[] = [];
  for (const item of items) {
    out.push(item);
    if (out.length >= MAX_ISSUE_EXAMPLES) break;
  }
  return out;
}

function issueMessageExamples(examples: string[] | undefined): string {
  if (!examples || examples.length === 0) return '';
  return ` (e.g. ${examples.join(', ')})`;
}

/**
 * Verify the chunk store read-only. Throws only when the destination cannot be
 * listed at all; every data/structure problem is reported in `issues`.
 */
export async function verifyChunkStore(
  options: VerifyChunkStoreOptions
): Promise<DedupVerifyResult> {
  const { store, signal } = options;
  const readData = options.readData === true;
  const expected = normalizeExpected(options.expectedManifests);
  signal?.throwIfAborted();

  const issues: DedupVerifyIssue[] = [];
  const addError = (
    code: DedupVerifyIssueCode,
    message: string,
    extra: Pick<DedupVerifyIssue, 'object' | 'count' | 'examples'> = {}
  ): void => {
    issues.push({ severity: 'error', code, message, ...extra });
  };
  const addWarning = (
    code: DedupVerifyIssueCode,
    message: string,
    extra: Pick<DedupVerifyIssue, 'object' | 'count' | 'examples'> = {}
  ): void => {
    issues.push({ severity: 'warning', code, message, ...extra });
  };

  const damagePackIds = new Set<string>();
  const damageIndexNames = new Set<string>();
  const failedManifestPaths = new Set<string>();
  const missingExpectedManifests: string[] = [];
  const badPlain = new ChunkTable();
  const badEncrypted = new ChunkTable();
  let missingCount = 0;
  let orphanPackIds: string[] = [];

  const [manifestPaths, packs, indexInfos] = await Promise.all([
    store.listManifests(signal),
    store.listPacks(signal),
    store.listIndexes(signal),
  ]);
  signal?.throwIfAborted();

  const packById = new Map(packs.map((pack) => [pack.name, pack]));
  const sortedPacks = packs.slice().sort((a, b) => a.name.localeCompare(b.name));
  const sortedIndexInfos = indexInfos
    .filter((info) => isSafeIndexName(info.name))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const indexNamesByPack = new Map<string, string[]>();
  const indexPositionByName = new Map<string, number>();
  for (let position = 0; position < sortedIndexInfos.length; position += 1) {
    const name = sortedIndexInfos[position]!.name;
    indexPositionByName.set(name, position);
    const packId = packIdFromIndexName(name)!;
    const list = indexNamesByPack.get(packId) ?? [];
    list.push(name);
    indexNamesByPack.set(packId, list);
  }

  const totalIndexBytes = sortedIndexInfos.reduce((sum, info) => sum + info.size, 0);
  let metadataDone = 0;
  let metadataBytesDone = 0;
  const emitMetadata = (): void => {
    options.onProgress?.({
      phase: 'metadata',
      packsDone: metadataDone,
      packsTotal: sortedIndexInfos.length,
      bytesDone: metadataBytesDone,
      bytesTotal: totalIndexBytes,
    });
  };
  emitMetadata();

  // --- Manifests: parse, verify expected hashes, collect live chunk ids. ---
  const livePlain = new ChunkTable({ u32Columns: [0, NO_VALUE] });
  const liveEncrypted = new ChunkTable({ u32Columns: [0, NO_VALUE] });
  const COL_FOUND = 0;
  const COL_CANON = 1;
  const garbageHint = createParseGarbageHint();
  let manifestCount = 0;
  let referenceCount = 0;
  let hasEncryptedManifests = false;
  let identities: string[] | null = null;
  let identitiesTried = false;
  let identitiesMissingReported = false;
  const resolveIdentities = async (): Promise<string[] | null> => {
    if (!identitiesTried) {
      identitiesTried = true;
      try {
        if (typeof options.identities === 'function') {
          identities = (await options.identities()) ?? null;
        } else {
          identities = options.identities ?? null;
        }
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        identities = null;
        if (!identitiesMissingReported) {
          identitiesMissingReported = true;
          addError(
            'identities-missing',
            `Failed to resolve age identities to verify encrypted chunk data in ${store.label}: ${describeError(error)}`
          );
        }
      }
    }
    if (!identities || identities.length === 0) {
      if (!identitiesMissingReported) {
        identitiesMissingReported = true;
        addError(
          'identities-missing',
          `Encrypted chunk data in ${store.label} requires age identities to verify`
        );
      }
      return null;
    }
    return identities;
  };
  const listedManifests = new Set(manifestPaths);
  for (const relPath of manifestPaths) {
    signal?.throwIfAborted();
    manifestCount += 1;
    let bytes: Uint8Array;
    try {
      bytes = await store.readManifest(relPath, signal);
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      failedManifestPaths.add(relPath);
      addError(
        'manifest-unreadable',
        `Failed to read chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`,
        { object: relPath }
      );
      continue;
    }
    if (bytes.byteLength > MAX_MANIFEST_BYTES) {
      failedManifestPaths.add(relPath);
      addError(
        'manifest-invalid',
        `Chunk manifest ${relPath} in ${store.label} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
        { object: relPath }
      );
      continue;
    }
    const expectedSha = expected.get(relPath);
    if (expectedSha) {
      const actualSha = sha256Hex(bytes);
      if (actualSha !== expectedSha) {
        failedManifestPaths.add(relPath);
        addError(
          'manifest-hash-mismatch',
          `Chunk manifest ${relPath} in ${store.label} does not match the run history: expected sha256 ${expectedSha}, got ${actualSha}. If this LazyBackup was recovered from an older copy of its data, a later run may have written it: restoring asks you to confirm, and the next run of this backup clears this`,
          { object: relPath }
        );
      }
    }
    let manifest;
    try {
      manifest = parseChunkManifest(bytes);
    } catch (error) {
      failedManifestPaths.add(relPath);
      addError(
        'manifest-invalid',
        `Invalid chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`,
        { object: relPath }
      );
      continue;
    }
    garbageHint(bytes.byteLength);
    if (!manifestStoreResolvesToStore(relPath, manifest.store)) {
      failedManifestPaths.add(relPath);
      addError(
        'manifest-store-mismatch',
        `Chunk manifest ${relPath} in ${store.label} has store ${JSON.stringify(manifest.store)}, which does not match its location`,
        { object: relPath }
      );
      continue;
    }
    if (manifest.encryption === 'age') {
      hasEncryptedManifests = true;
      const ids = await resolveIdentities();
      if (ids) {
        try {
          const sealedPlain = await decryptAgeBytes(
            Buffer.from(manifest.sealed!, 'base64'),
            ids
          );
          parseSealedChunkMetadata(sealedPlain);
        } catch (error) {
          failedManifestPaths.add(relPath);
          addError(
            'manifest-invalid',
            `Invalid sealed chunk metadata in ${relPath} (${store.label}): ${describeError(error)}`,
            { object: relPath }
          );
        }
      }
    }
    const target = manifest.encryption === 'age' ? liveEncrypted : livePlain;
    for (const id of manifest.chunks) target.insertHex(id);
    referenceCount += manifest.chunks.length;
  }
  for (const relPath of expected.keys()) {
    if (!listedManifests.has(relPath)) {
      missingExpectedManifests.push(relPath);
      addError(
        'manifest-missing',
        `Chunk manifest ${relPath} is listed in the run history but is missing from ${store.label}`,
        { object: relPath }
      );
    }
  }

  // Encrypted manifests/indexes need identities; without them the store
  // cannot be verified (already reported as an error above).
  const hasEncryptedIndexes = sortedIndexInfos.some((info) =>
    isEncryptedIndexName(info.name)
  );
  if (identitiesMissingReported && (hasEncryptedIndexes || hasEncryptedManifests)) {
    return finalize();
  }
  if (hasEncryptedIndexes) {
    const resolved = await resolveIdentities();
    if (!resolved) return finalize();
    identities = resolved;
  }

  // --- Indexes: decrypt, parse, validate pack size, resolve live chunks. ---
  const packsWithoutIndex = new Set<string>();
  const packsWithLiveChunks = new Set<string>();
  const packsWithValidIndex = new Set<string>();
  const validIndexNames = new Set<string>();
  const orphanIndexNames: string[] = [];

  const decodeIndex = (
    name: string,
    pack: StoreObjectInfo,
    encrypted: boolean,
    raw: Uint8Array
  ): Promise<ChunkIndex> => {
    const packId = packIdFromIndexName(name)!;
    return (async () => {
      try {
        let bytes: Uint8Array = raw;
        if (encrypted) {
          if (!identities || identities.length === 0) {
            throw new IdentitiesUnavailableError(
              'age identities are required to decrypt this index'
            );
          }
          try {
            bytes = await decryptAgeBytes(bytes, identities);
          } catch (error) {
            if (isNoIdentityMatchedError(error)) {
              throw new NoIdentityMatchedError(describeError(error));
            }
            throw new IndexDecodeFailureError(describeError(error));
          }
          if (bytes.byteLength > MAX_INDEX_BYTES) {
            throw new IndexDecodeFailureError(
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
          throw new IndexDecodeFailureError(describeError(error));
        }
        if (parsed.packSize !== pack.size) {
          throw new PackSizeMismatchError(
            packId,
            `packSize ${parsed.packSize} does not match pack size ${pack.size}`
          );
        }
        return parsed;
      } catch (error) {
        if (
          error instanceof IdentitiesUnavailableError ||
          error instanceof NoIdentityMatchedError ||
          error instanceof PackSizeMismatchError ||
          error instanceof IndexDecodeFailureError
        ) {
          throw error;
        }
        throw new IndexDecodeFailureError(describeError(error));
      }
    })();
  };

  const attemptReadIndex = async (
    name: string,
    pack: StoreObjectInfo,
    encrypted: boolean
  ): Promise<IndexAttempt> => {
    try {
      const index = await readIndexDecoded(
        store,
        name,
        (raw) => decodeIndex(name, pack, encrypted, raw),
        signal
      );
      return { ok: true, index };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (error instanceof PackSizeMismatchError) {
        return {
          ok: false,
          kind: 'pack-size-mismatch',
          reason: error.message,
          packId: error.packId,
        };
      }
      if (error instanceof IdentitiesUnavailableError) {
        return { ok: false, kind: 'identity-unavailable', reason: error.message };
      }
      if (error instanceof NoIdentityMatchedError) {
        return { ok: false, kind: 'no-identity', reason: error.message };
      }
      if (error instanceof IndexDecodeFailureError) {
        return { ok: false, kind: 'decode', reason: error.message };
      }
      if (isChunkMissingError(error)) {
        return { ok: false, kind: 'missing', reason: describeError(error) };
      }
      return { ok: false, kind: 'read-error', reason: describeError(error) };
    }
  };

  await mapWithConcurrency(
    sortedIndexInfos,
    INDEX_READ_CONCURRENCY,
    async (info, position): Promise<void> => {
      try {
        signal?.throwIfAborted();
        const name = info.name;
        const packId = packIdFromIndexName(name)!;
        const encrypted = isEncryptedIndexName(name);
        const pack = packById.get(packId);
        if (!pack) {
          orphanIndexNames.push(name);
          return;
        }
        const first = await attemptReadIndex(name, pack, encrypted);
        if (first.ok) {
          foldValidIndex(first.index, name, packId, encrypted, position);
          return;
        }
        let failure = first;
        if (
          first.kind !== 'no-identity' &&
          first.kind !== 'identity-unavailable'
        ) {
          const second = await attemptReadIndex(name, pack, encrypted);
          if (second.ok) {
            foldValidIndex(second.index, name, packId, encrypted, position);
            return;
          }
          failure = second;
        }
        if (!failure.ok) {
          if (first.packId) damagePackIds.add(first.packId);
          if (failure.packId) damagePackIds.add(failure.packId);
          if (first.kind === 'decode' && failure.kind === 'decode') {
            damageIndexNames.add(name);
          }
          addError(
            'index-invalid',
            `Invalid chunk index ${name} in ${store.label}: ${failure.reason}`,
            { object: name }
          );
        }
      } finally {
        metadataDone += 1;
        metadataBytesDone += info.size;
        emitMetadata();
      }
    }
  );

  function foldValidIndex(
    index: ChunkIndex,
    name: string,
    packId: string,
    encrypted: boolean,
    position: number
  ): void {
    const target = encrypted ? liveEncrypted : livePlain;
    for (const [id] of index.chunks) {
      const entry = target.findHex(id);
      if (entry < 0) continue;
      target.setU32(COL_FOUND, entry, 1);
      const current = target.getU32(COL_CANON, entry);
      if (current === NO_VALUE || position < current) {
        target.setU32(COL_CANON, entry, position);
      }
      packsWithLiveChunks.add(packId);
    }
    packsWithValidIndex.add(packId);
    validIndexNames.add(name);
  }

  if (orphanIndexNames.length > 0) {
    addWarning(
      'orphan-index',
      `${orphanIndexNames.length} chunk index(es) in ${store.label} have no pack (swept by GC after the grace period)`,
      {
        count: orphanIndexNames.length,
        examples: examplesOf(orphanIndexNames.slice().sort()),
      }
    );
  }

  // Packs with no index at all (crashed landing) are reported as warnings.
  for (const pack of sortedPacks) {
    if (!indexNamesByPack.has(pack.name)) {
      packsWithoutIndex.add(pack.name);
    }
  }
  orphanPackIds = [...packsWithoutIndex].sort();
  if (orphanPackIds.length > 0) {
    addWarning(
      'orphan-pack',
      `${orphanPackIds.length} chunk pack(s) in ${store.label} have no index (swept by GC after the grace period)`,
      { count: orphanPackIds.length, examples: examplesOf(orphanPackIds) }
    );
  }

  // Live chunks without a usable location in an existing pack.
  const missingSamples: string[] = [];
  for (const table of [livePlain, liveEncrypted]) {
    for (let entry = 0; entry < table.size; entry += 1) {
      if (table.getU32(COL_FOUND, entry) !== 0) continue;
      missingCount += 1;
      if (missingSamples.length < MAX_ISSUE_EXAMPLES) {
        missingSamples.push(table.keyHex(entry));
      }
    }
  }
  if (missingCount > 0) {
    addError(
      'chunk-missing',
      `${missingCount} chunk(s) referenced by manifests are missing from ${store.label}${issueMessageExamples(missingSamples)}`,
      { count: missingCount, examples: missingSamples }
    );
  }

  const unreferencedPacks = sortedPacks
    .filter((pack) => packsWithValidIndex.has(pack.name) && !packsWithLiveChunks.has(pack.name))
    .map((pack) => pack.name);
  if (unreferencedPacks.length > 0) {
    addWarning(
      'unreferenced-pack',
      `${unreferencedPacks.length} chunk pack(s) in ${store.label} are not referenced by any manifest (GC removes them after the grace period)`,
      { count: unreferencedPacks.length, examples: examplesOf(unreferencedPacks) }
    );
  }

  // --- Deep check: read every pack once and verify its bytes and blobs. ---
  const recheck = new Set(options.recheckPacks ?? []);
  const dataPacks = readData
    ? sortedPacks
    : sortedPacks.filter((pack) => recheck.has(pack.name));
  if (dataPacks.length > 0) {
    const packConcurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? PACK_READ_CONCURRENCY)
    );
    const totalPackBytes = dataPacks.reduce((sum, pack) => sum + pack.size, 0);
    let dataPacksDone = 0;
    let dataBytesDone = 0;
    const emitData = (): void => {
      options.onProgress?.({
        phase: 'data',
        packsDone: dataPacksDone,
        packsTotal: dataPacks.length,
        bytesDone: dataBytesDone,
        bytesTotal: totalPackBytes,
      });
    };
    emitData();

    let relisted: {
      packs: Set<string>;
      packsWithIndex: Set<string>;
    } | null = null;
    const relistOnce = async (): Promise<{
      packs: Set<string>;
      packsWithIndex: Set<string>;
    }> => {
      if (!relisted) {
        const [newPacks, newIndexes] = await Promise.all([
          store.listPacks(signal),
          store.listIndexes(signal),
        ]);
        const packsSet = new Set(newPacks.map((item) => item.name));
        const packsWithIndex = new Set<string>();
        for (const info of newIndexes) {
          if (!isSafeIndexName(info.name)) continue;
          packsWithIndex.add(packIdFromIndexName(info.name)!);
        }
        relisted = { packs: packsSet, packsWithIndex };
      }
      return relisted;
    };
    const packRetiredConcurrently = async (packId: string): Promise<boolean> => {
      const state = await relistOnce();
      return !state.packs.has(packId) && !state.packsWithIndex.has(packId);
    };

    const readWholePack = async (
      pack: StoreObjectInfo
    ): Promise<Uint8Array> => {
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
      return ranges[0]!;
    };

    const markBadChunk = (
      id: string,
      encrypted: boolean,
      indexPosition: number | undefined
    ): void => {
      if (indexPosition === undefined) return;
      const liveTable = encrypted ? liveEncrypted : livePlain;
      const entry = liveTable.findHex(id);
      if (entry < 0) return;
      if (liveTable.getU32(COL_CANON, entry) !== indexPosition) return;
      if (encrypted) badEncrypted.insertHex(id);
      else badPlain.insertHex(id);
    };

    await mapWithConcurrency(
      dataPacks,
      packConcurrency,
      async (pack: StoreObjectInfo): Promise<void> => {
        try {
          signal?.throwIfAborted();
          if (pack.size < 1 || pack.size > MAX_PACK_BYTES) {
            addError(
              'pack-oversized',
              `Chunk pack ${pack.name}.pack in ${store.label} has an invalid size of ${pack.size} bytes (limit ${MAX_PACK_BYTES})`,
              { object: pack.name }
            );
            return;
          }
          const indexNames = indexNamesByPack.get(pack.name) ?? [];
          // Orphan packs (no index) are unreferenced and swept by GC; never
          // spend a deep read on them or report their bytes as damage.
          if (indexNames.length === 0) return;
          let bytes: Uint8Array;
          try {
            bytes = await readWholePack(pack);
          } catch (error) {
            if (signal?.aborted) throw abortError(signal);
            if (isChunkMissingError(error) && (await packRetiredConcurrently(pack.name))) {
              return;
            }
            if (isLocalEioError(error)) {
              damagePackIds.add(pack.name);
            }
            addError(
              'pack-unreadable',
              `Failed to read chunk pack ${pack.name}.pack in ${store.label}: ${describeError(error)}`,
              { object: pack.name }
            );
            return;
          }
          let actualSha = sha256Hex(bytes);
          let confirmedCorrupt = false;
          if (actualSha !== pack.name) {
            // Re-read the whole pack once: transient read/RAM flakes must not
            // condemn a healthy pack.
            let second: Uint8Array;
            try {
              second = await readWholePack(pack);
            } catch (error) {
              if (signal?.aborted) throw abortError(signal);
              if (isChunkMissingError(error) && (await packRetiredConcurrently(pack.name))) {
                return;
              }
              if (isLocalEioError(error)) {
                damagePackIds.add(pack.name);
              }
              addError(
                'pack-unreadable',
                `Failed to read chunk pack ${pack.name}.pack in ${store.label}: ${describeError(error)}`,
                { object: pack.name }
              );
              return;
            }
            const secondSha = sha256Hex(second);
            if (secondSha !== pack.name) {
              confirmedCorrupt = true;
              actualSha = secondSha;
              damagePackIds.add(pack.name);
              addError(
                'pack-corrupt',
                `Chunk pack ${pack.name}.pack in ${store.label} integrity check failed: expected sha256 ${pack.name}, got ${actualSha}`,
                { object: pack.name }
              );
            }
            bytes = second;
          }
          const corruptSamples: string[] = [];
          const corruptDetails: string[] = [];
          let corruptCount = 0;
          const recordCorrupt = (id: string, detail: string): void => {
            corruptCount += 1;
            if (corruptSamples.length < MAX_ISSUE_EXAMPLES) corruptSamples.push(id);
            if (corruptDetails.length < 3) corruptDetails.push(`${id}: ${detail}`);
          };
          for (const indexName of indexNames) {
            signal?.throwIfAborted();
            const encrypted = isEncryptedIndexName(indexName);
            let index: ChunkIndex;
            try {
              const raw = await store.readIndex(indexName, signal);
              let indexBytes: Uint8Array = raw;
              if (encrypted) {
                if (!identities || identities.length === 0) {
                  if (!identitiesMissingReported) {
                    identitiesMissingReported = true;
                    addError(
                      'identities-missing',
                      `Encrypted chunk pack ${pack.name}.pack in ${store.label} requires age identities to verify`
                    );
                  }
                  continue;
                }
                indexBytes = await decryptAgeBytes(indexBytes, identities);
              }
              index = parseChunkIndex(indexBytes, {
                packId: pack.name,
                encryption: encrypted ? 'age' : 'none',
              });
            } catch (error) {
              if (signal?.aborted) throw abortError(signal);
              // The structure pass already reported an unreadable index (or the
              // index changed between passes; report it here as well).
              if (validIndexNames.has(indexName)) {
                addError(
                  'index-invalid',
                  `Invalid chunk index ${indexName} in ${store.label}: ${describeError(error)}`,
                  { object: indexName }
                );
              }
              continue;
            }
            if (index.packSize !== pack.size) {
              if (validIndexNames.has(indexName)) {
                addError(
                  'index-invalid',
                  `Invalid chunk index ${indexName} in ${store.label}: packSize ${index.packSize} does not match pack size ${pack.size}`,
                  { object: indexName }
                );
              }
              damagePackIds.add(pack.name);
              continue;
            }
            const indexPosition = indexPositionByName.get(indexName);
            for (const [id, offset, length] of index.chunks) {
              signal?.throwIfAborted();
              const blob = bytes.subarray(offset, offset + length);
              if (blob.byteLength !== length) {
                recordCorrupt(id, 'stored blob is shorter than the index says');
                markBadChunk(id, encrypted, indexPosition);
                continue;
              }
              const checked = await verifyStoredChunk(id, blob, {
                encrypted,
                identities: identities ?? undefined,
              });
              if (!checked.ok) {
                recordCorrupt(id, checked.reason);
                markBadChunk(id, encrypted, indexPosition);
              }
            }
          }
          if (corruptCount > 0) {
            damagePackIds.add(pack.name);
            if (!confirmedCorrupt) {
              addError(
                'chunk-corrupt',
                `${corruptCount} chunk blob(s) in pack ${pack.name}.pack of ${store.label} failed integrity checks (${corruptDetails.join('; ')})`,
                { object: pack.name, count: corruptCount, examples: corruptSamples }
              );
            }
          }
        } finally {
          dataPacksDone += 1;
          dataBytesDone += pack.size;
          emitData();
        }
      }
    );
  }

  return finalize();

  async function finalize(): Promise<DedupVerifyResult> {
    const damage = await buildDamage();
    const errorCount = issues.filter((issue) => issue.severity === 'error').length;
    const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
    return {
      ok: errorCount === 0,
      readData,
      label: store.label,
      manifests: {
        count: manifestCount,
        references: referenceCount,
      },
      indexes: {
        count: sortedIndexInfos.length,
      },
      packs: {
        count: sortedPacks.length,
        bytes: sortedPacks.reduce((sum, pack) => sum + pack.size, 0),
        orphans: orphanPackIds.length,
      },
      chunks: {
        live: livePlain.size + liveEncrypted.size,
        missing: missingCount,
      },
      issues,
      errorCount,
      warningCount,
      damage,
    };
  }

  async function buildDamage(): Promise<DedupVerifyDamage> {
    const allPacks = [...damagePackIds].sort();
    const allIndexes = [...damageIndexNames].sort();
    let truncated = false;
    let damagePacks = allPacks;
    if (damagePacks.length > MAX_DAMAGE_LIST) {
      truncated = true;
      damagePacks = allPacks.slice(0, MAX_DAMAGE_LIST);
    }
    let damageIndexes = allIndexes;
    if (damageIndexes.length > MAX_DAMAGE_LIST) {
      truncated = true;
      damageIndexes = allIndexes.slice(0, MAX_DAMAGE_LIST);
    }

    const manifestDamage: DedupVerifyDamage['manifests'] = [];
    const failedPaths = new Set(failedManifestPaths);
    const needManifestRead =
      missingCount > 0 || badPlain.size > 0 || badEncrypted.size > 0;
    if (needManifestRead) {
      for (const relPath of manifestPaths) {
        signal?.throwIfAborted();
        if (failedPaths.has(relPath)) continue;
        let bytes: Uint8Array;
        try {
          bytes = await store.readManifest(relPath, signal);
        } catch {
          if (signal?.aborted) throw abortError(signal);
          manifestDamage.push({ relPath, missingChunks: 0, damagedChunks: 0 });
          continue;
        }
        let manifest;
        try {
          manifest = parseChunkManifest(bytes);
        } catch {
          manifestDamage.push({ relPath, missingChunks: 0, damagedChunks: 0 });
          continue;
        }
        garbageHint(bytes.byteLength);
        const encrypted = manifest.encryption === 'age';
        const liveTable = encrypted ? liveEncrypted : livePlain;
        const badTable = encrypted ? badEncrypted : badPlain;
        let missingChunks = 0;
        let damagedChunks = 0;
        for (const id of manifest.chunks) {
          const entry = liveTable.findHex(id);
          if (entry < 0 || liveTable.getU32(COL_FOUND, entry) === 0) {
            missingChunks += 1;
          }
          if (badTable.findHex(id) >= 0) damagedChunks += 1;
        }
        if (missingChunks > 0 || damagedChunks > 0) {
          manifestDamage.push({ relPath, missingChunks, damagedChunks });
        }
      }
    }
    for (const relPath of failedPaths) {
      manifestDamage.push({ relPath, missingChunks: 0, damagedChunks: 0 });
    }
    for (const relPath of missingExpectedManifests) {
      if (failedPaths.has(relPath)) continue;
      manifestDamage.push({ relPath, missingChunks: 0, damagedChunks: 0 });
    }
    manifestDamage.sort((a, b) => a.relPath.localeCompare(b.relPath));
    let damageManifests = manifestDamage;
    if (damageManifests.length > MAX_DAMAGE_LIST) {
      truncated = true;
      damageManifests = manifestDamage.slice(0, MAX_DAMAGE_LIST);
    }
    return {
      packs: damagePacks,
      indexes: damageIndexes,
      truncated,
      manifests: damageManifests,
    };
  }
}
