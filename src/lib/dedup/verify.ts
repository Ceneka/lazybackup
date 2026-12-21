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
import { gunzipSync } from 'zlib';
import { CHUNKER_TAR_MEMBER_V1, CHUNKER_V1 } from './chunker';
import { ChunkTable, NO_VALUE } from './chunk-table';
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
import type { ChunkStore, StoreObjectInfo } from './store';

const INDEX_READ_CONCURRENCY = 8;
const PACK_READ_CONCURRENCY = 2;
/** Largest raw chunk either chunker can produce (tar-member chunks are ≤ max too). */
const MAX_RAW_CHUNK_BYTES = Math.max(CHUNKER_V1.max, CHUNKER_TAR_MEMBER_V1.max);
const MAX_ISSUE_EXAMPLES = 5;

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
  | 'unreferenced-pack';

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
   * Manifests expected to exist at the destination (rel path → sha256), e.g.
   * from the run history (`artifactSha256`). Missing or mismatched manifests
   * are errors; other manifests present at the destination are still verified.
   */
  expectedManifests?: ReadonlyMap<string, string> | Record<string, string>;
  signal?: AbortSignal;
  /** Concurrent pack reads during a deep check (default 2). */
  concurrency?: number;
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

  // --- Manifests: parse, verify expected hashes, collect live chunk ids. ---
  const livePlain = new ChunkTable({ u32Columns: [0] });
  const liveEncrypted = new ChunkTable({ u32Columns: [0] });
  let manifestCount = 0;
  let referenceCount = 0;
  let orphanPackIds: string[] = [];
  let missingCount = 0;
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
      addError(
        'manifest-unreadable',
        `Failed to read chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`,
        { object: relPath }
      );
      continue;
    }
    if (bytes.byteLength > MAX_MANIFEST_BYTES) {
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
        addError(
          'manifest-hash-mismatch',
          `Chunk manifest ${relPath} in ${store.label} does not match the run history: expected sha256 ${expectedSha}, got ${actualSha}`,
          { object: relPath }
        );
      }
    }
    let manifest;
    try {
      manifest = parseChunkManifest(bytes);
    } catch (error) {
      addError(
        'manifest-invalid',
        `Invalid chunk manifest ${relPath} in ${store.label}: ${describeError(error)}`,
        { object: relPath }
      );
      continue;
    }
    if (!manifestStoreResolvesToStore(relPath, manifest.store)) {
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
    return buildResult();
  }
  if (hasEncryptedIndexes) {
    const resolved = await resolveIdentities();
    if (!resolved) return buildResult();
    identities = resolved;
  }

  // --- Indexes: decrypt, parse, validate pack size, resolve live chunks. ---
  const listedIndexNames = new Set(sortedIndexInfos.map((info) => info.name));
  const packIdsWithIndex = new Set<string>();
  const packsWithLiveChunks = new Set<string>();
  const packsWithValidIndex = new Set<string>();
  const orphanIndexNames: string[] = [];

  await mapWithConcurrency(
    sortedIndexInfos,
    INDEX_READ_CONCURRENCY,
    async (info): Promise<void> => {
      signal?.throwIfAborted();
      const name = info.name;
      const packId = packIdFromIndexName(name)!;
      const encrypted = isEncryptedIndexName(name);
      const pack = packById.get(packId);
      if (!pack) {
        orphanIndexNames.push(name);
        return;
      }
      try {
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
          signal
        );
        const target = encrypted ? liveEncrypted : livePlain;
        for (const [id] of index.chunks) {
          const entry = target.findHex(id);
          if (entry < 0) continue;
          target.setU32(0, entry, 1);
          packsWithLiveChunks.add(packId);
        }
        packsWithValidIndex.add(packId);
      } catch (error) {
        if (signal?.aborted) throw abortError(signal);
        addError(
          'index-invalid',
          `Invalid chunk index ${name} in ${store.label}: ${describeError(error)}`,
          { object: name }
        );
      }
    }
  );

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
    if (!listedIndexNames.has(`${pack.name}.idx`) && !listedIndexNames.has(`${pack.name}.idx.age`)) {
      packIdsWithIndex.add(pack.name);
    }
  }
  orphanPackIds = [...packIdsWithIndex].sort();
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
      if (table.getU32(0, entry) !== 0) continue;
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
  if (readData) {
    const packConcurrency = Math.max(
      1,
      Math.floor(options.concurrency ?? PACK_READ_CONCURRENCY)
    );
    await mapWithConcurrency(
      sortedPacks,
      packConcurrency,
      async (pack: StoreObjectInfo): Promise<void> => {
        signal?.throwIfAborted();
        if (pack.size < 1 || pack.size > MAX_PACK_BYTES) {
          addError(
            'pack-oversized',
            `Chunk pack ${pack.name}.pack in ${store.label} has an invalid size of ${pack.size} bytes (limit ${MAX_PACK_BYTES})`,
            { object: pack.name }
          );
          return;
        }
        let bytes: Uint8Array;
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
          bytes = ranges[0]!;
        } catch (error) {
          if (signal?.aborted) throw abortError(signal);
          addError(
            'pack-unreadable',
            `Failed to read chunk pack ${pack.name}.pack in ${store.label}: ${describeError(error)}`,
            { object: pack.name }
          );
          return;
        }
        const actualSha = sha256Hex(bytes);
        if (actualSha !== pack.name) {
          addError(
            'pack-corrupt',
            `Chunk pack ${pack.name}.pack in ${store.label} integrity check failed: expected sha256 ${pack.name}, got ${actualSha}`,
            { object: pack.name }
          );
          // The pack bytes are not the pack its indexes describe: skip chunk
          // decoding (it would only repeat the same corruption many times).
          return;
        }
        const indexNames = sortedIndexInfos
          .filter((info) => packIdFromIndexName(info.name) === pack.name)
          .map((info) => info.name);
        if (indexNames.length === 0) return;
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
                addError(
                  'identities-missing',
                  `Encrypted chunk pack ${pack.name}.pack in ${store.label} requires age identities to verify`
                );
                return;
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
            if (packsWithValidIndex.has(pack.name)) {
              addError(
                'index-invalid',
                `Invalid chunk index ${indexName} in ${store.label}: ${describeError(error)}`,
                { object: indexName }
              );
            }
            continue;
          }
          if (index.packSize !== pack.size) {
            addError(
              'index-invalid',
              `Invalid chunk index ${indexName} in ${store.label}: packSize ${index.packSize} does not match pack size ${pack.size}`,
              { object: indexName }
            );
            continue;
          }
          for (const [id, offset, length] of index.chunks) {
            signal?.throwIfAborted();
            const blob = bytes.subarray(offset, offset + length);
            if (blob.byteLength !== length) {
              recordCorrupt(id, 'stored blob is shorter than the index says');
              continue;
            }
            try {
              let gzipBytes: Buffer;
              if (encrypted) {
                gzipBytes = await decryptAgeBytes(blob, identities!);
              } else {
                gzipBytes = Buffer.from(blob);
              }
              const rawChunk = gunzipSync(gzipBytes, {
                maxOutputLength: MAX_RAW_CHUNK_BYTES,
              });
              if (!encrypted) {
                const digest = sha256Hex(rawChunk);
                if (digest !== id) {
                  recordCorrupt(id, `plaintext sha256 is ${digest}`);
                }
              }
            } catch (error) {
              if (signal?.aborted) throw abortError(signal);
              recordCorrupt(id, describeError(error));
            }
          }
        }
        if (corruptCount > 0) {
          addError(
            'chunk-corrupt',
            `${corruptCount} chunk blob(s) in pack ${pack.name}.pack of ${store.label} failed integrity checks (${corruptDetails.join('; ')})`,
            { object: pack.name, count: corruptCount, examples: corruptSamples }
          );
        }
      }
    );
  }

  return buildResult();

  function buildResult(): DedupVerifyResult {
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
    };
  }
}
