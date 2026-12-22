/**
 * Bro Space peer verification and repair (Part D).
 *
 * Sender-side metadata verification reads the local catalog (indexes and
 * manifests mirrored by PeerChunkStore) plus live history manifests. The
 * actual on-disk check happens on the friend: mailbox peers answer via
 * `/api/peers/agent/work` + `/check`, direct peers via `/api/peers/store/check`.
 * Only the friend's own size/hash result is used; pack corruption is mapped
 * back to the manifests/chunks that reference it.
 *
 * Repair for peers is deliberately simple (no salvage):
 * - a missing/damaged manifest or index that is still good in the catalog is
 *   re-staged/uploaded to the friend;
 * - a damaged pack has its catalog index removed and its pack+index
 *   deleted/tombstoned on the friend (honouring open recalls), so the next
 *   backup uploads those chunks again (content-addressed chunks heal old runs);
 * - a missing pack only loses its catalog index. Nothing is deleted on the
 *   friend: if the files come back (a disk that was not mounted), old runs can
 *   still be restored from them.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import {
  backupHistory,
  peerDeletes,
  peerRunObjects,
  type peers as peerSchema,
} from '@/lib/db/schema';
import {
  CHUNK_STORE_DIR,
  MAX_INDEX_BYTES,
  assertSafeIndexName,
  assertSafeManifestRelPath,
  isChunkManifestName,
  isEncryptedIndexName,
  manifestStoreResolvesToStore,
  packIdFromIndexName,
  parseChunkIndex,
  parseChunkManifest,
  type ChunkIndex,
  type ChunkManifest,
  type ChunkStore,
  type DedupVerifyIssue,
  type DedupVerifyIssueCode,
  type DedupVerifyResult,
  type RepairChunkStoreResult,
  type StoreObjectInfo,
} from '@/lib/dedup';
import { verifyChunkStore } from '@/lib/dedup';
import { requireDecryptIdentities } from '@/lib/crypto/keys';
import {
  deleteCatalogIndex,
  joinPeerKey,
  listCatalogIndexes,
  readCatalogIndex,
  readCatalogManifest,
} from '@/lib/peer/dedup-catalog';
import { checkPeerStoreObjects, type PeerStoreCheckResult } from '@/lib/peer/client';
import { deletePeerRunObject } from '@/lib/peer/run-objects';
import { listStagedObjects } from '@/lib/peer/staging';
import { listObjectKeysWithOpenRecalls } from '@/lib/peer/recall';
import { normalizeS3Prefix } from './destination';
import {
  prepareDedupVerify,
  type DedupVerifyConfig,
  type ExpectedManifestMap,
} from './dedup-verify';
import { createPeerChunkStore } from './dedup-peer-store';

type PeerRow = typeof peerSchema.$inferSelect;

export type PeerCheckKind = 'pack' | 'index' | 'manifest';

export type PeerLiveObject = {
  kind: PeerCheckKind;
  /** Pack id, index file name, or manifest rel path. */
  object: string;
  expectSize: number;
  expectSha256: string;
};

export type PeerCheckSpec = PeerLiveObject & {
  objectKey: string;
  hash: boolean;
};

export type PeerCatalogIndex = {
  name: string;
  size: number;
  mtimeMs: number;
  packId: string;
  encrypted: boolean;
  rawBytes?: Uint8Array;
  parsed?: ChunkIndex;
  valid: boolean;
};

export type PeerCatalogSnapshot = {
  peer: PeerRow;
  base: string;
  storePrefix: string;
  /** Live history manifests under this destination (tombstoned ones removed). */
  expectedManifests: Map<string, string>;
  /** Catalog bytes for live manifests that could be read. */
  manifestBytes: Map<string, Uint8Array>;
  parsedManifests: Map<string, ChunkManifest>;
  indexes: PeerCatalogIndex[];
  packSizes: Map<string, number>;
  livePackIds: Set<string>;
  liveIndexNames: Set<string>;
  /** Every live, delivered object check expectation by full peer object key. */
  liveObjects: Map<string, PeerLiveObject>;
  /** chunk id -> sorted pack ids (from valid catalog indexes). */
  chunkOwners: Map<string, string[]>;
};

export type PeerCheckOutcome = {
  objectKey: string;
  hash: boolean;
  exists: boolean | null;
  size: number | null;
  sha256: string | null;
  error: string | null;
  expectSize: number;
  expectSha256: string;
};

export type PeerVerifyPrepareOptions = {
  readData?: boolean;
  /** Packs from the last finished check: still hashed by a quick check. */
  recheckPacks?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (progress: import('@/lib/dedup').DedupVerifyProgress) => void;
  includeChecks?: boolean;
  /** Skip objects still staged or not yet ACKed (true for verify jobs). */
  filterDelivered?: boolean;
};

export type PeerVerifyPrepared = {
  peer: PeerRow;
  base: string;
  storePrefix: string;
  mapping: ExpectedManifestMap;
  snapshot: PeerCatalogSnapshot;
  metadata: DedupVerifyResult;
  checks: PeerCheckSpec[];
};

/** Error text a friend reports when its disk cannot read a file's sectors. */
const DISK_READ_FAILURE = /\bEIO\b/;

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorWithCode(message: string, code = 'ENOENT'): Error {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function decryptAgeBytes(bytes: Uint8Array, identities: string[]): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

async function resolveIdentitiesLazy(): Promise<string[] | null> {
  try {
    const identities = await requireDecryptIdentities();
    return identities && identities.length > 0 ? identities : null;
  } catch {
    return null;
  }
}

function peerBase(config: DedupVerifyConfig): string {
  return normalizeS3Prefix(config.destinationPath);
}

function requirePeer(config: DedupVerifyConfig): PeerRow {
  if (!config.destinationPeer) {
    throw new Error('Bro Space peer destination is missing');
  }
  return config.destinationPeer;
}

/**
 * Load the sender-side catalog state: live manifests, catalog indexes, which
 * packs are referenced by live manifests, and the expected on-disk objects.
 */
export async function buildPeerCatalogSnapshot(
  config: DedupVerifyConfig,
  mapping: ExpectedManifestMap,
  options: { signal?: AbortSignal } = {}
): Promise<PeerCatalogSnapshot> {
  const peer = requirePeer(config);
  const base = peerBase(config);
  const storePrefix = joinPeerKey(base, CHUNK_STORE_DIR);
  const signal = options.signal;
  signal?.throwIfAborted();

  const deletedRows = await db
    .select({ objectKey: peerDeletes.objectKey })
    .from(peerDeletes)
    .where(eq(peerDeletes.peerId, peer.id))
    .catch(() => [] as Array<{ objectKey: string }>);
  const deletedKeys = new Set(deletedRows.map((row) => row.objectKey));

  const expectedManifests = new Map<string, string>();
  const manifestBytes = new Map<string, Uint8Array>();
  const parsedManifests = new Map<string, ChunkManifest>();
  for (const [relPath, sha] of mapping.expected) {
    const manifestKey = joinPeerKey(base, relPath);
    if (deletedKeys.has(manifestKey)) continue;
    expectedManifests.set(relPath, sha);
    try {
      const bytes = await readCatalogManifest(peer.id, base, relPath);
      manifestBytes.set(relPath, bytes);
      try {
        const manifest = parseChunkManifest(bytes);
        if (manifestStoreResolvesToStore(relPath, manifest.store)) {
          parsedManifests.set(relPath, manifest);
        }
      } catch {
        // Metadata verification reports the invalid manifest.
      }
    } catch {
      // Missing/unreadable catalog manifest: expected map still reports it.
    }
    signal?.throwIfAborted();
  }

  const catalogIndexes = await listCatalogIndexes(peer.id, base);
  const indexes: PeerCatalogIndex[] = [];
  let identities: string[] | null | undefined;
  const getIdentities = async (): Promise<string[] | null> => {
    if (identities === undefined) identities = await resolveIdentitiesLazy();
    return identities;
  };
  for (const info of catalogIndexes) {
    signal?.throwIfAborted();
    if (!/\.idx(?:\.age)?$/.test(info.name)) continue;
    let packId: string | null = null;
    try {
      assertSafeIndexName(info.name);
      packId = packIdFromIndexName(info.name);
    } catch {
      packId = null;
    }
    if (!packId) continue;
    const encrypted = isEncryptedIndexName(info.name);
    let rawBytes: Uint8Array | undefined;
    let parsed: ChunkIndex | undefined;
    let valid = false;
    try {
      rawBytes = await readCatalogIndex(peer.id, base, info.name);
    } catch {
      rawBytes = undefined;
    }
    if (rawBytes) {
      try {
        let bytes: Uint8Array = rawBytes;
        if (encrypted) {
          const ids = await getIdentities();
          if (!ids) throw new Error('age identities are required to decrypt this index');
          bytes = await decryptAgeBytes(rawBytes, ids);
          if (bytes.byteLength > MAX_INDEX_BYTES) {
            throw new Error(`Chunk index ${info.name} exceeds maximum size`);
          }
        }
        parsed = parseChunkIndex(bytes, {
          packId,
          encryption: encrypted ? 'age' : 'none',
        });
        valid = true;
      } catch {
        valid = false;
      }
    }
    indexes.push({
      name: info.name,
      size: info.size,
      mtimeMs: info.mtimeMs,
      packId,
      encrypted,
      rawBytes,
      parsed,
      valid,
    });
  }
  indexes.sort((a, b) => a.name.localeCompare(b.name));

  const packSizes = new Map<string, number>();
  const chunkOwnersMap = new Map<string, Set<string>>();
  for (const index of indexes) {
    if (!index.valid || !index.parsed) continue;
    const packId = index.packId;
    if (!packSizes.has(packId)) packSizes.set(packId, index.parsed.packSize);
    for (const [id] of index.parsed.chunks) {
      let owners = chunkOwnersMap.get(id);
      if (!owners) {
        owners = new Set();
        chunkOwnersMap.set(id, owners);
      }
      owners.add(packId);
    }
  }
  const chunkOwners = new Map<string, string[]>();
  for (const [id, owners] of chunkOwnersMap) {
    chunkOwners.set(id, [...owners].sort());
  }

  const liveChunkIds = new Set<string>();
  for (const manifest of parsedManifests.values()) {
    for (const id of manifest.chunks) liveChunkIds.add(id);
  }
  const livePackIds = new Set<string>();
  for (const [chunkId, owners] of chunkOwners) {
    if (!liveChunkIds.has(chunkId)) continue;
    for (const packId of owners) livePackIds.add(packId);
  }
  const liveIndexNames = new Set<string>();
  for (const index of indexes) {
    if (livePackIds.has(index.packId)) liveIndexNames.add(index.name);
  }

  const liveObjects = new Map<string, PeerLiveObject>();
  for (const [relPath, bytes] of manifestBytes) {
    const objectKey = joinPeerKey(base, relPath);
    if (deletedKeys.has(objectKey)) continue;
    liveObjects.set(objectKey, {
      kind: 'manifest',
      object: relPath,
      expectSize: bytes.byteLength,
      expectSha256: sha256Hex(bytes),
    });
  }
  for (const index of indexes) {
    if (!liveIndexNames.has(index.name) || !index.rawBytes) continue;
    const objectKey = joinPeerKey(storePrefix, 'index', index.name);
    if (deletedKeys.has(objectKey)) continue;
    liveObjects.set(objectKey, {
      kind: 'index',
      object: index.name,
      expectSize: index.rawBytes.byteLength,
      expectSha256: sha256Hex(index.rawBytes),
    });
  }
  for (const packId of livePackIds) {
    const objectKey = joinPeerKey(storePrefix, 'packs', `${packId}.pack`);
    if (deletedKeys.has(objectKey)) continue;
    const packSize = packSizes.get(packId);
    if (packSize === undefined) continue;
    liveObjects.set(objectKey, {
      kind: 'pack',
      object: packId,
      expectSize: packSize,
      expectSha256: packId,
    });
  }

  return {
    peer,
    base,
    storePrefix,
    expectedManifests,
    manifestBytes,
    parsedManifests,
    indexes,
    packSizes,
    livePackIds,
    liveIndexNames,
    liveObjects,
    chunkOwners,
  };
}

/** Read-only ChunkStore view over the sender catalog for verifyChunkStore metadata. */
function createPeerVerifyStoreAdapter(snapshot: PeerCatalogSnapshot): ChunkStore {
  const indexByName = new Map(snapshot.indexes.map((index) => [index.name, index]));
  const packList: StoreObjectInfo[] = [...snapshot.packSizes.entries()].map(
    ([packId, size]) => ({ name: packId, size, mtimeMs: 0 })
  );
  // Include packs whose only catalog indexes failed to parse so the index
  // worker reports index-invalid instead of mistaking it for an orphan index.
  const seenPacks = new Set(packList.map((pack) => pack.name));
  for (const index of snapshot.indexes) {
    if (seenPacks.has(index.packId)) continue;
    seenPacks.add(index.packId);
    packList.push({ name: index.packId, size: 0, mtimeMs: 0 });
  }
  packList.sort((a, b) => a.name.localeCompare(b.name));

  return {
    label: `bro ${snapshot.peer.name} (${snapshot.base || '/'})`,
    async listPacks(signal?: AbortSignal) {
      signal?.throwIfAborted();
      return packList;
    },
    async listIndexes(signal?: AbortSignal) {
      signal?.throwIfAborted();
      return snapshot.indexes.map((index) => ({
        name: index.name,
        size: index.size,
        mtimeMs: index.mtimeMs,
      }));
    },
    async listManifests(signal?: AbortSignal) {
      signal?.throwIfAborted();
      return [...snapshot.manifestBytes.keys()].sort();
    },
    async readManifest(relPath: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const bytes = snapshot.manifestBytes.get(relPath);
      if (!bytes) {
        throw errorWithCode(`Chunk manifest ${relPath} not found in the sender catalog`);
      }
      return bytes;
    },
    async readIndex(name: string, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const index = indexByName.get(name);
      if (!index || !index.rawBytes) {
        throw errorWithCode(`Chunk index ${name} is missing from the sender catalog`);
      }
      return index.rawBytes;
    },
    async readPackRanges(): Promise<Uint8Array[]> {
      throw new Error('Peer verification never reads pack bytes from the friend');
    },
    async putPack(): Promise<void> {
      throw new Error('Peer verification store is read-only');
    },
    async putIndex(): Promise<void> {
      throw new Error('Peer verification store is read-only');
    },
    async putManifest(): Promise<void> {
      throw new Error('Peer verification store is read-only');
    },
    async deletePacks(): Promise<void> {
      throw new Error('Peer verification store is read-only');
    },
    async deleteIndexes(): Promise<void> {
      throw new Error('Peer verification store is read-only');
    },
    async sweepTemp(): Promise<number> {
      return 0;
    },
    async dispose(): Promise<void> {},
  };
}

/** Skip checks for objects still staged or not yet ACKed for the friend. */
export async function filterDeliveredPeerChecks(
  peer: PeerRow,
  checks: readonly PeerCheckSpec[]
): Promise<PeerCheckSpec[]> {
  if (checks.length === 0) return [];
  const stagedKeys = new Set<string>();
  if (peer.transport !== 'direct') {
    const staged = await listStagedObjects(peer.id).catch(() => []);
    for (const object of staged) stagedKeys.add(object.key);
  }
  const tracked = await db
    .select({
      objectKey: peerRunObjects.objectKey,
      acked: peerRunObjects.acked,
      historyStatus: backupHistory.status,
    })
    .from(peerRunObjects)
    .leftJoin(backupHistory, eq(backupHistory.id, peerRunObjects.historyId))
    .where(eq(peerRunObjects.peerId, peer.id))
    .catch(() => []);
  const pendingKeys = new Set<string>();
  for (const row of tracked) {
    if (!row.acked || (row.historyStatus && row.historyStatus !== 'success')) {
      pendingKeys.add(row.objectKey);
    }
  }
  return checks.filter(
    (check) => !stagedKeys.has(check.objectKey) && !pendingKeys.has(check.objectKey)
  );
}

/** Build the peer check plan (including delivered filtering) and run metadata verify. */
export async function preparePeerVerify(
  config: DedupVerifyConfig,
  options: PeerVerifyPrepareOptions = {}
): Promise<PeerVerifyPrepared> {
  const readData = options.readData === true;
  const support = await prepareDedupVerify(config);
  if (!support.supported) {
    throw new Error(support.reason);
  }
  const peer = requirePeer(config);
  const base = peerBase(config);
  const snapshot = await buildPeerCatalogSnapshot(config, support.mapping, {
    signal: options.signal,
  });
  const adapter = createPeerVerifyStoreAdapter(snapshot);
  options.signal?.throwIfAborted();
  const metadata = await verifyChunkStore({
    store: adapter,
    identities: () => requireDecryptIdentities(),
    readData: false,
    expectedManifests: snapshot.expectedManifests,
    signal: options.signal,
    onProgress: options.onProgress,
  });

  let checks: PeerCheckSpec[] = [];
  if (options.includeChecks !== false) {
    const recheck = new Set(options.recheckPacks ?? []);
    for (const [objectKey, live] of snapshot.liveObjects) {
      const hash =
        readData || (live.kind === 'pack' && recheck.has(live.object));
      checks.push({
        objectKey,
        kind: live.kind,
        object: live.object,
        expectSize: live.expectSize,
        expectSha256: live.expectSha256,
        hash,
      });
    }
    checks.sort((a, b) => a.objectKey.localeCompare(b.objectKey));
    if (options.filterDelivered !== false) {
      const total = checks.length;
      checks = await filterDeliveredPeerChecks(peer, checks);
      const undelivered = total - checks.length;
      if (undelivered > 0) {
        metadata.issues.push({
          severity: 'warning',
          code: 'peer-not-delivered',
          count: undelivered,
          message: `${undelivered} file(s) are still waiting to reach your friend and were not checked.`,
        });
        metadata.warningCount += 1;
      }
    }
  }

  return {
    peer,
    base,
    storePrefix: snapshot.storePrefix,
    mapping: support.mapping,
    snapshot,
    metadata,
    checks,
  };
}

function kindNoun(kind: PeerCheckKind): string {
  if (kind === 'pack') return 'chunk pack';
  if (kind === 'index') return 'chunk index';
  return 'backup record';
}

function missingCode(kind: PeerCheckKind): DedupVerifyIssueCode {
  return kind === 'pack'
    ? 'peer-pack-missing'
    : kind === 'index'
      ? 'peer-index-missing'
      : 'peer-manifest-missing';
}

function corruptCode(kind: PeerCheckKind): DedupVerifyIssueCode {
  return kind === 'pack'
    ? 'peer-pack-corrupt'
    : kind === 'index'
      ? 'peer-index-corrupt'
      : 'peer-manifest-corrupt';
}

function sizeCode(kind: PeerCheckKind): DedupVerifyIssueCode {
  return kind === 'pack'
    ? 'peer-pack-size-mismatch'
    : kind === 'index'
      ? 'peer-index-size-mismatch'
      : 'peer-manifest-size-mismatch';
}

/**
 * Fold the friend's check results into the metadata result, ignoring objects
 * that were deleted/tombstoned/replaced while waiting. Missing/size/hash
 * failures mark the object and the live manifests whose canonical chunk
 * location is a damaged pack. A read error is only confirmed damage when the
 * disk itself failed (EIO, same rule as local stores) or the pack was already
 * known to be damaged; anything else is an issue to look at.
 */
export function applyPeerCheckOutcomes(
  base: DedupVerifyResult,
  snapshot: PeerCatalogSnapshot,
  outcomes: readonly PeerCheckOutcome[],
  options: {
    readData: boolean;
    peerName: string;
    knownDamagedPacks?: readonly string[];
  }
): DedupVerifyResult {
  const knownDamaged = new Set(options.knownDamagedPacks ?? []);
  const issues: DedupVerifyIssue[] = base.issues.map((issue) => ({ ...issue }));
  const damagePacks = new Set(base.damage.packs);
  const damageIndexes = new Set(base.damage.indexes);
  const damageManifests = new Map(
    base.damage.manifests.map((entry) => [
      entry.relPath,
      { ...entry },
    ])
  );
  const missingPacks = new Set<string>();
  const damagedPacks = new Set<string>();

  for (const outcome of outcomes) {
    const live = snapshot.liveObjects.get(outcome.objectKey);
    if (!live) continue; // deleted / tombstoned / GC'd while waiting
    if (
      live.expectSize !== outcome.expectSize ||
      live.expectSha256 !== outcome.expectSha256
    ) {
      continue; // replaced while waiting
    }
    const objectLabel = `${kindNoun(live.kind)} ${live.object}`;
    if (outcome.error && outcome.error.trim()) {
      issues.push({
        severity: 'error',
        code: 'peer-read-error',
        object: live.object,
        message: `Could not read ${objectLabel} on your friend's device: ${outcome.error.trim()}`,
      });
      if (
        live.kind === 'pack' &&
        (DISK_READ_FAILURE.test(outcome.error) || knownDamaged.has(live.object))
      ) {
        damagedPacks.add(live.object);
        damagePacks.add(live.object);
      }
      continue;
    }
    if (outcome.exists === null) {
      issues.push({
        severity: 'error',
        code: 'peer-read-error',
        object: live.object,
        message: `Your friend's app did not return a result for ${objectLabel}.`,
      });
      continue;
    }
    const markDamaged = (
      code: DedupVerifyIssueCode,
      message: string,
      kind: 'missing' | 'damaged'
    ): void => {
      issues.push({
        severity: 'error',
        code,
        object: live.object,
        message,
      });
      if (live.kind === 'pack') {
        if (kind === 'missing') missingPacks.add(live.object);
        else damagedPacks.add(live.object);
        damagePacks.add(live.object);
      } else if (live.kind === 'index') {
        damageIndexes.add(live.object);
      } else {
        const existing = damageManifests.get(live.object);
        if (!existing) {
          damageManifests.set(live.object, {
            relPath: live.object,
            missingChunks: 0,
            damagedChunks: 0,
          });
        }
      }
    };

    if (!outcome.exists) {
      markDamaged(
        missingCode(live.kind),
        `${kindNoun(live.kind)[0]!.toUpperCase()}${kindNoun(live.kind).slice(1)} ${live.object} is missing from your friend's device.`,
        'missing'
      );
      continue;
    }
    if (outcome.size === null || outcome.size !== live.expectSize) {
      const got = outcome.size === null ? 'no size' : String(outcome.size);
      markDamaged(
        sizeCode(live.kind),
        `${kindNoun(live.kind)[0]!.toUpperCase()}${kindNoun(live.kind).slice(1)} ${live.object} on your friend's device has the wrong size: expected ${live.expectSize} bytes, got ${got}.`,
        'damaged'
      );
      continue;
    }
    if (outcome.hash) {
      if (!outcome.sha256) {
        issues.push({
          severity: 'error',
          code: 'peer-read-error',
          object: live.object,
          message: `Your friend's app did not report a hash for ${objectLabel}.`,
        });
        continue;
      }
      if (outcome.sha256.toLowerCase() !== live.expectSha256) {
        markDamaged(
          corruptCode(live.kind),
          `${kindNoun(live.kind)[0]!.toUpperCase()}${kindNoun(live.kind).slice(1)} ${live.object} on your friend's device failed its integrity check: expected sha256 ${live.expectSha256}, got ${outcome.sha256}.`,
          'damaged'
        );
      }
    }
  }

  let missingChunkCount = base.chunks.missing;
  if (missingPacks.size > 0 || damagedPacks.size > 0) {
    const computed = new Map<string, { relPath: string; missingChunks: number; damagedChunks: number }>();
    const missingChunkIds = new Set<string>();
    for (const [relPath, manifest] of snapshot.parsedManifests) {
      let missingChunks = 0;
      let damagedChunks = 0;
      for (const id of manifest.chunks) {
        const owners = snapshot.chunkOwners.get(id);
        if (!owners || owners.length === 0) {
          missingChunks += 1;
          missingChunkIds.add(id);
          continue;
        }
        const canonical = owners[0]!;
        if (missingPacks.has(canonical)) {
          missingChunks += 1;
          missingChunkIds.add(id);
        } else if (damagedPacks.has(canonical)) {
          damagedChunks += 1;
        }
      }
      if (missingChunks > 0 || damagedChunks > 0) {
        computed.set(relPath, { relPath, missingChunks, damagedChunks });
      }
    }
    for (const [relPath, entry] of computed) {
      damageManifests.set(relPath, entry);
    }
    missingChunkCount = missingChunkIds.size;
  }

  const packs = [...damagePacks].sort();
  const indexes = [...damageIndexes].sort();
  const manifests = [...damageManifests.values()].sort((a, b) =>
    a.relPath.localeCompare(b.relPath)
  );
  const MAX_LIST = 20_000;
  let truncated = base.damage.truncated === true;
  let outPacks = packs;
  let outIndexes = indexes;
  let outManifests = manifests;
  if (outPacks.length > MAX_LIST) {
    truncated = true;
    outPacks = outPacks.slice(0, MAX_LIST);
  }
  if (outIndexes.length > MAX_LIST) {
    truncated = true;
    outIndexes = outIndexes.slice(0, MAX_LIST);
  }
  if (outManifests.length > MAX_LIST) {
    truncated = true;
    outManifests = outManifests.slice(0, MAX_LIST);
  }
  const errorCount = issues.filter((issue) => issue.severity === 'error').length;
  const warningCount = issues.filter((issue) => issue.severity === 'warning').length;
  return {
    ...base,
    readData: options.readData,
    issues,
    errorCount,
    warningCount,
    ok: errorCount === 0,
    chunks: { ...base.chunks, missing: missingChunkCount },
    damage: {
      packs: outPacks,
      indexes: outIndexes,
      truncated,
      manifests: outManifests,
    },
  };
}

function outcomeFromStoreResult(
  spec: PeerCheckSpec,
  result: PeerStoreCheckResult | undefined
): PeerCheckOutcome {
  return {
    objectKey: spec.objectKey,
    hash: spec.hash,
    exists: result ? result.exists : null,
    size: result?.size ?? null,
    sha256: result?.sha256 ?? null,
    error: result?.error ?? null,
    expectSize: spec.expectSize,
    expectSha256: spec.expectSha256,
  };
}

function batchByBytes(
  specs: readonly PeerCheckSpec[],
  maxKeys: number,
  maxBytes: number
): PeerCheckSpec[][] {
  const batches: PeerCheckSpec[][] = [];
  let current: PeerCheckSpec[] = [];
  let bytes = 0;
  for (const spec of specs) {
    if (
      current.length > 0 &&
      (current.length >= maxKeys || bytes + spec.expectSize > maxBytes)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(spec);
    bytes += spec.expectSize;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

const DIRECT_QUICK_BATCH_KEYS = 100;
const DIRECT_HASH_BATCH_KEYS = 10;
const DIRECT_HASH_BATCH_BYTES = 32 * 1024 * 1024;

/** Direct transport: call `/api/peers/store/check` in bounded batches and evaluate. */
export async function runDirectPeerChecks(
  prepared: PeerVerifyPrepared,
  options: {
    readData: boolean;
    knownDamagedPacks?: readonly string[];
    signal?: AbortSignal;
  }
): Promise<DedupVerifyResult> {
  const outcomes: PeerCheckOutcome[] = [];
  const quick = prepared.checks.filter((check) => !check.hash);
  const hashed = prepared.checks.filter((check) => check.hash);
  for (const batch of batchByBytes(quick, DIRECT_QUICK_BATCH_KEYS, Number.MAX_SAFE_INTEGER)) {
    options.signal?.throwIfAborted();
    const results = await checkPeerStoreObjects(
      prepared.peer,
      batch.map((spec) => spec.objectKey),
      false,
      { signal: options.signal }
    );
    const byKey = new Map(results.map((result) => [result.key, result]));
    for (const spec of batch) {
      outcomes.push(outcomeFromStoreResult(spec, byKey.get(spec.objectKey)));
    }
  }
  for (const batch of batchByBytes(hashed, DIRECT_HASH_BATCH_KEYS, DIRECT_HASH_BATCH_BYTES)) {
    options.signal?.throwIfAborted();
    const results = await checkPeerStoreObjects(
      prepared.peer,
      batch.map((spec) => spec.objectKey),
      true,
      { signal: options.signal, timeoutMs: 120_000 }
    );
    const byKey = new Map(results.map((result) => [result.key, result]));
    for (const spec of batch) {
      outcomes.push(outcomeFromStoreResult(spec, byKey.get(spec.objectKey)));
    }
  }
  return applyPeerCheckOutcomes(prepared.metadata, prepared.snapshot, outcomes, {
    readData: options.readData,
    peerName: prepared.peer.name,
    knownDamagedPacks: options.knownDamagedPacks,
  });
}

/** Build check outcomes for peer issues whose repair object was skipped. */
export function outcomesForSkippedPeerIssues(
  issues: readonly DedupVerifyIssue[] | undefined,
  snapshot: PeerCatalogSnapshot,
  skippedObjects: ReadonlySet<string>
): PeerCheckOutcome[] {
  const out: PeerCheckOutcome[] = [];
  for (const issue of issues ?? []) {
    if (!issue.object || !skippedObjects.has(issue.object)) continue;
    if (!issue.code.startsWith('peer-')) continue;
    const kind: PeerCheckKind | null = issue.code.startsWith('peer-pack-')
      ? 'pack'
      : issue.code.startsWith('peer-index-')
        ? 'index'
        : issue.code.startsWith('peer-manifest-')
          ? 'manifest'
          : null;
    if (!kind) continue;
    let live: PeerLiveObject | null = null;
    let objectKey = '';
    for (const [key, candidate] of snapshot.liveObjects) {
      if (candidate.kind === kind && candidate.object === issue.object) {
        live = candidate;
        objectKey = key;
        break;
      }
    }
    if (!live) continue;
    const base = {
      objectKey,
      hash: true,
      size: live.expectSize,
      sha256: null as string | null,
      error: null as string | null,
      expectSize: live.expectSize,
      expectSha256: live.expectSha256,
    };
    if (issue.code === 'peer-read-error') {
      out.push({ ...base, exists: true, error: issue.message || 'read failed' });
    } else if (issue.code.endsWith('-missing')) {
      out.push({ ...base, exists: false });
    } else if (issue.code.endsWith('-size-mismatch')) {
      out.push({ ...base, exists: true, size: live.expectSize + 1 });
    } else if (issue.code.endsWith('-corrupt')) {
      const wrong = live.expectSha256 === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);
      out.push({ ...base, exists: true, sha256: wrong });
    }
  }
  return out;
}

export type PeerRepairResult = RepairChunkStoreResult & {
  reuploadedIndexes: string[];
  reuploadedManifests: string[];
};

export type PeerRepairInput = {
  config: DedupVerifyConfig;
  damage: {
    packs: string[];
    indexes: string[];
    manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
  };
  issues?: readonly DedupVerifyIssue[];
  signal?: AbortSignal;
  onLog?: (line: string) => void;
};

function issueObjects(
  issues: readonly DedupVerifyIssue[] | undefined,
  codes: readonly DedupVerifyIssueCode[]
): string[] {
  const out: string[] = [];
  for (const issue of issues ?? []) {
    if (!codes.includes(issue.code) || !issue.object) continue;
    if (!out.includes(issue.object)) out.push(issue.object);
  }
  return out;
}

function peerManifestRelFromObjectKey(
  objectKey: string,
  base: string
): string | null {
  const prefix = base ? `${base}/` : '';
  if (prefix && !objectKey.startsWith(prefix)) return null;
  const relPath = prefix ? objectKey.slice(prefix.length) : objectKey;
  if (!relPath || relPath.split('/').length > 2) return null;
  try {
    assertSafeManifestRelPath(relPath);
    return relPath;
  } catch {
    return null;
  }
}

/**
 * Repair a peer deduplicated store without salvage: re-upload good catalog
 * indexes/manifests missing or damaged on the friend; for missing/damaged packs
 * drop the catalog index and delete/tombstone pack+index on the friend so the
 * next backup uploads those chunks again.
 */
export async function repairPeerDedupStore(
  input: PeerRepairInput
): Promise<PeerRepairResult> {
  const signal = input.signal;
  const log = (line: string) => input.onLog?.(line);
  const peer = requirePeer(input.config);
  const support = await prepareDedupVerify(input.config);
  if (!support.supported) throw new Error(support.reason);
  const mapping = support.mapping;
  const base = peerBase(input.config);
  const storePrefix = joinPeerKey(base, CHUNK_STORE_DIR);
  const snapshot = await buildPeerCatalogSnapshot(input.config, mapping, { signal });

  const packCandidates = new Set<string>([
    ...input.damage.packs,
    ...issueObjects(input.issues, [
      'peer-pack-missing',
      'peer-pack-corrupt',
      'peer-pack-size-mismatch',
    ]),
  ]);
  const missingPacks = new Set(issueObjects(input.issues, ['peer-pack-missing']));
  const indexCandidates = new Set<string>([
    ...input.damage.indexes,
    ...issueObjects(input.issues, [
      'peer-index-missing',
      'peer-index-corrupt',
      'peer-index-size-mismatch',
    ]),
  ]);
  const manifestCandidates = new Set<string>(
    issueObjects(input.issues, [
      'peer-manifest-missing',
      'peer-manifest-corrupt',
      'peer-manifest-size-mismatch',
    ]).map((object) => {
      // Issue.object for manifests is the rel path; tolerate a full key too.
      if (mapping.expected.has(object)) return object;
      return peerManifestRelFromObjectKey(object, base) ?? object;
    })
  );

  const liveHistoryIds: string[] = [];
  for (const ids of mapping.historyIdsByRelPath.values()) {
    for (const id of ids) if (!liveHistoryIds.includes(id)) liveHistoryIds.push(id);
  }
  const defaultHistoryId = liveHistoryIds[0] ?? '';
  const storesByHistory = new Map<string, ReturnType<typeof createPeerChunkStore>>();
  const storeForHistory = (historyId: string) => {
    let store = storesByHistory.get(historyId);
    if (!store) {
      store = createPeerChunkStore({
        peer,
        base,
        historyId,
        configId: input.config.id,
      });
      storesByHistory.set(historyId, store);
    }
    return store;
  };

  const openRecalls = await listObjectKeysWithOpenRecalls(peer.id).catch(
    () => new Set<string>()
  );
  const skipped: Array<{ object: string; reason: string }> = [];
  const retiredPacks: string[] = [];
  const retiredIndexes: string[] = [];
  const reuploadedIndexes: string[] = [];
  const reuploadedManifests: string[] = [];
  let checkedPacks = 0;

  // --- Packs: drop the catalog index; delete pack+index when damaged. ---
  for (const packId of [...packCandidates].sort()) {
    signal?.throwIfAborted();
    checkedPacks += 1;
    if (!/^[0-9a-f]{64}$/.test(packId)) {
      skipped.push({ object: packId, reason: 'Invalid pack id' });
      continue;
    }
    const indexNames = snapshot.indexes
      .filter((index) => index.packId === packId)
      .map((index) => index.name);
    const packKey = joinPeerKey(storePrefix, 'packs', `${packId}.pack`);
    const indexKeys = indexNames.map((name) =>
      joinPeerKey(storePrefix, 'index', name)
    );
    if (
      openRecalls.has(packKey) ||
      indexKeys.some((key) => openRecalls.has(key))
    ) {
      skipped.push({
        object: packId,
        reason: 'A restore recall is still using this pack; try again when it finishes.',
      });
      continue;
    }
    if (missingPacks.has(packId)) {
      for (const name of indexNames) {
        await deleteCatalogIndex(peer.id, base, name);
        indexCandidates.delete(name);
        retiredIndexes.push(name);
      }
      retiredPacks.push(packId);
      log(`Forgot missing chunk pack ${packId}; the next backup will upload its chunks again.`);
      continue;
    }
    const store = storeForHistory(defaultHistoryId);
    if (indexNames.length > 0) {
      try {
        await store.deleteIndexes(indexNames, signal);
        for (const name of indexNames) {
          retiredIndexes.push(name);
          indexCandidates.delete(name);
        }
      } catch (error) {
        // Still drop the catalog copy: otherwise landing keeps reusing chunks
        // from the damaged pack. The remote delete failure is reported below.
        for (const name of indexNames) {
          try {
            await deleteCatalogIndex(peer.id, base, name);
            indexCandidates.delete(name);
            retiredIndexes.push(name);
          } catch {
            // ignore, report the original failure
          }
        }
        skipped.push({
          object: packId,
          reason: `Could not remove chunk index on your friend's device: ${describeError(error)}`,
        });
      }
    }
    try {
      await store.deletePacks([packId], signal);
      retiredPacks.push(packId);
      log(
        `Retired chunk pack ${packId} (${indexNames.length} index(es)); the next backup will upload its chunks again.`
      );
    } catch (error) {
      skipped.push({
        object: packId,
        reason: `Could not delete chunk pack on your friend's device: ${describeError(error)}`,
      });
    }
  }

  // Choose a live history row for an index re-upload. Prefer one whose
  // manifest is known to reference the pack; otherwise the first live run.
  const historyForIndex = (packId: string): string => {
    for (const [relPath, ids] of mapping.historyIdsByRelPath) {
      const manifest = snapshot.parsedManifests.get(relPath);
      if (
        manifest &&
        (manifest.packs.includes(packId) ||
          manifest.chunks.some((id) => snapshot.chunkOwners.get(id)?.includes(packId)))
      ) {
        if (ids[0]) return ids[0];
      }
    }
    return defaultHistoryId;
  };

  // --- Indexes: re-upload from a good catalog copy. ---
  for (const name of [...indexCandidates].sort()) {
    signal?.throwIfAborted();
    const indexKey = joinPeerKey(storePrefix, 'index', name);
    if (openRecalls.has(indexKey)) {
      skipped.push({
        object: name,
        reason: 'A restore recall is still using this index; try again when it finishes.',
      });
      continue;
    }
    const catalogIndex = snapshot.indexes.find((index) => index.name === name);
    if (!catalogIndex || !catalogIndex.rawBytes || !catalogIndex.valid) {
      skipped.push({
        object: name,
        reason:
          'The local catalog copy of this chunk index is missing or damaged, so it cannot be uploaded again. Run a new backup to rebuild it.',
      });
      continue;
    }
    if (packCandidates.has(catalogIndex.packId)) continue;
    const historyId = historyForIndex(catalogIndex.packId) || defaultHistoryId;
    if (!historyId) {
      skipped.push({
        object: name,
        reason: 'No live backup run exists to associate this repair upload with.',
      });
      continue;
    }
    try {
      const store = storeForHistory(historyId);
      await store.putIndex(name, catalogIndex.rawBytes, signal);
      reuploadedIndexes.push(name);
      log(`Re-uploaded chunk index ${name} to your friend's device.`);
    } catch (error) {
      skipped.push({
        object: name,
        reason: `Could not upload chunk index: ${describeError(error)}`,
      });
      await deletePeerRunObject(historyId, indexKey).catch(() => {});
    } finally {
      // Direct uploads are delivered at once; mailbox rows stay until the ACK
      // (where completePeerMailboxAck drops them without firing a success ping).
      if (peer.transport === 'direct') {
        await deletePeerRunObject(historyId, indexKey).catch(() => {});
      }
    }
  }

  // --- Manifests: re-upload from a good catalog copy. ---
  for (const relPath of [...manifestCandidates].sort()) {
    signal?.throwIfAborted();
    if (!isChunkManifestName(relPath.split('/').pop() ?? '')) continue;
    const manifestKey = joinPeerKey(base, relPath);
    if (openRecalls.has(manifestKey)) {
      skipped.push({
        object: relPath,
        reason: 'A restore recall is still using this manifest; try again when it finishes.',
      });
      continue;
    }
    const bytes = snapshot.manifestBytes.get(relPath);
    if (!bytes) {
      skipped.push({
        object: relPath,
        reason:
          'The local catalog copy of this backup record is missing, so it cannot be uploaded again. Run a new backup.',
      });
      continue;
    }
    const expectedSha = mapping.expected.get(relPath);
    if (expectedSha && sha256Hex(bytes) !== expectedSha) {
      skipped.push({
        object: relPath,
        reason:
          'The local catalog copy of this backup record does not match its history hash and cannot be re-uploaded.',
      });
      continue;
    }
    try {
      const manifest = parseChunkManifest(bytes);
      if (!manifestStoreResolvesToStore(relPath, manifest.store)) {
        throw new Error('Manifest store does not match its location');
      }
    } catch (error) {
      skipped.push({
        object: relPath,
        reason: `The local catalog copy of this backup record is invalid: ${describeError(error)}`,
      });
      continue;
    }
    const historyId = mapping.historyIdsByRelPath.get(relPath)?.[0] ?? defaultHistoryId;
    if (!historyId) {
      skipped.push({
        object: relPath,
        reason: 'No live backup run exists to associate this repair upload with.',
      });
      continue;
    }
    try {
      const store = storeForHistory(historyId);
      await store.putManifest(relPath, bytes, signal);
      reuploadedManifests.push(relPath);
      log(`Re-uploaded backup record ${relPath} to your friend's device.`);
    } catch (error) {
      skipped.push({
        object: relPath,
        reason: `Could not upload backup record: ${describeError(error)}`,
      });
      await deletePeerRunObject(historyId, manifestKey).catch(() => {});
    } finally {
      if (peer.transport === 'direct') {
        await deletePeerRunObject(historyId, manifestKey).catch(() => {});
      }
    }
  }

  // Chunks whose only catalog locations were retired packs are now lost.
  const retiredSet = new Set(retiredPacks);
  const lostChunks = new Set<string>();
  if (retiredSet.size > 0) {
    for (const manifest of snapshot.parsedManifests.values()) {
      for (const id of manifest.chunks) {
        const owners = snapshot.chunkOwners.get(id);
        if (owners && owners.length > 0 && owners.every((owner) => retiredSet.has(owner))) {
          lostChunks.add(id);
        }
      }
    }
  }

  return {
    checkedPacks,
    healthyPacks: [],
    retiredPacks,
    retiredIndexes,
    salvagedChunks: 0,
    writtenPacks: 0,
    lostChunks: lostChunks.size,
    skipped,
    reuploadedIndexes,
    reuploadedManifests,
  };
}
