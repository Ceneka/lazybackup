/**
 * Sender-side ChunkStore for deduplicated Bro Space destinations.
 *
 * Packs/indexes/manifests are staged in the mailbox or uploaded directly to the
 * peer with the existing peer protocols; indexes and manifests are also copied
 * to the local catalog (`lib/peer/dedup-catalog`). Every object is tracked in
 * `peer_run_objects` so the run counts as delivered only when all are ACKed.
 */
import * as age from 'age-encryption';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory, peerDeletes, peers } from '@/lib/db/schema';
import {
  CHUNK_STORE_DIR,
  assertPackId,
  assertSafeIndexName,
  assertSafeManifestRelPath,
  createLocalChunkStore,
  isChunkManifestName,
  isEncryptedIndexName,
  isSafeIndexName,
  parseChunkIndex,
  parseChunkManifest,
  type ChunkStore,
  type PackRange,
  type StoreObjectInfo,
} from '@/lib/dedup';
import { ChunkMissingError } from '@/lib/dedup/store';
import {
  deletePeerObject,
  downloadPeerObject,
  uploadPeerObject,
} from '@/lib/peer/client';
import { sha256File } from '@/lib/peer/digest';
import {
  deleteCatalogIndex,
  listCatalogIndexes,
  pruneEmptyCatalogDirs,
  readCatalogIndex,
  readCatalogManifest,
  sweepCatalogTemp,
  writeCatalogIndex,
  writeCatalogManifest,
} from '@/lib/peer/dedup-catalog';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { assertStagingQuota, stagedObjectExists, writeStagedObject } from '@/lib/peer/staging';
import { packObjectKeys } from '@/lib/peer/run-packs';
import { readStoredStateUnverifiedSince } from '@/lib/peer/stored-state';
import { assertSafePeerObjectKey } from '@/lib/peer/storage';
import {
  listLostPeerObjects,
  recordPeerRunObject,
  trackWaitingPeerObjects,
} from '@/lib/peer/run-objects';

type PeerRow = typeof peers.$inferSelect;

export type PeerChunkStoreClient = {
  uploadPeerObject: typeof uploadPeerObject;
  deletePeerObject: typeof deletePeerObject;
  downloadPeerObject: typeof downloadPeerObject;
};

export type PeerChunkStoreOptions = {
  peer: PeerRow;
  /** Normalized destination base prefix (without leading/trailing slash). */
  base: string;
  historyId: string;
  configId: string;
  /** Age identities used to decrypt catalog `.idx.age` indexes in listPacks. */
  identities?: string[];
  bandwidthLimitKbps?: number | null;
  /** Injectable peer client seam (tests). */
  client?: Partial<PeerChunkStoreClient>;
  /** Extra manifest paths (e.g. the current run before its success row lands). */
  extraManifests?: string[];
};

const DEFAULT_CLIENT: PeerChunkStoreClient = {
  uploadPeerObject,
  deletePeerObject,
  downloadPeerObject,
};

function joinKey(...parts: string[]): string {
  return parts
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function withTempBytesFile<T>(
  bytes: Uint8Array,
  fn: (filePath: string) => Promise<T>
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-dedup-'));
  await fs.chmod(dir, 0o700).catch(() => {});
  try {
    const filePath = path.join(dir, 'object');
    await fs.writeFile(filePath, bytes, { mode: 0o600 });
    return await fn(filePath);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function decryptAgeBytes(bytes: Uint8Array, identities: string[]): Promise<Buffer> {
  const decrypter = new age.Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = await decrypter.decrypt(bytes);
  return Buffer.from(plain as Uint8Array);
}

export type DeletePeerKeysResult = {
  deletedKeys: string[];
  skippedRecallKeys: string[];
  failed: Array<{ key: string; error: string }>;
};

/**
 * Delete object keys from a peer using its transport (mailbox tombstones or
 * direct DELETE), skipping keys with an open recall. Shared by the chunk store
 * and failed-run cleanup.
 */
export async function deletePeerObjectKeys(options: {
  peer: PeerRow | null;
  keys: string[];
  client?: Partial<Pick<PeerChunkStoreClient, 'deletePeerObject'>>;
  signal?: AbortSignal;
}): Promise<DeletePeerKeysResult> {
  const result: DeletePeerKeysResult = {
    deletedKeys: [],
    skippedRecallKeys: [],
    failed: [],
  };
  options.signal?.throwIfAborted();
  const unique = [...new Set(options.keys)];
  if (unique.length === 0) return result;
  if (!options.peer) {
    // Peer row is gone: nothing can be deleted remotely; treat keys as gone.
    result.deletedKeys.push(...unique);
    return result;
  }
  const peer = options.peer;
  const client: PeerChunkStoreClient = {
    ...DEFAULT_CLIENT,
    ...(options.client ?? {}),
  };
  const validKeys: string[] = [];
  for (const key of unique) {
    try {
      validKeys.push(assertSafePeerObjectKey(key));
    } catch (error) {
      result.failed.push({ key, error: describeError(error) });
    }
  }
  const { listObjectKeysWithOpenRecalls } = await import('@/lib/peer/recall');
  const openRecalls = await listObjectKeysWithOpenRecalls(peer.id);
  const allowed: string[] = [];
  for (const key of validKeys) {
    if (openRecalls.has(key)) result.skippedRecallKeys.push(key);
    else allowed.push(key);
  }
  if (allowed.length === 0) return result;

  if (peer.transport === 'direct') {
    for (const key of allowed) {
      options.signal?.throwIfAborted();
      if (peer.status !== 'active') {
        result.failed.push({
          key,
          error: `Peer "${peer.name}" is ${peer.status}; cannot delete objects`,
        });
        continue;
      }
      try {
        await client.deletePeerObject(peer, key);
        result.deletedKeys.push(key);
      } catch (error) {
        result.failed.push({ key, error: describeError(error) });
      }
    }
    return result;
  }

  const { enqueueMailboxDeletes } = await import('@/lib/peer/retention');
  // Also frees the staged copies.
  await enqueueMailboxDeletes(peer.id, allowed);
  result.deletedKeys.push(...allowed);
  return result;
}

export class PeerChunkStore implements ChunkStore {
  readonly label: string;
  readonly peer: PeerRow;
  readonly base: string;
  readonly storePrefix: string;
  readonly historyId: string;
  readonly configId: string;
  private readonly identities: string[];
  private readonly bandwidthLimitKbps: number | null;
  private readonly client: PeerChunkStoreClient;
  private readonly extraManifests: string[];

  constructor(options: PeerChunkStoreOptions) {
    this.peer = options.peer;
    this.base = options.base;
    this.storePrefix = joinKey(this.base, CHUNK_STORE_DIR);
    this.historyId = options.historyId;
    this.configId = options.configId;
    this.identities = options.identities ?? [];
    this.bandwidthLimitKbps = options.bandwidthLimitKbps ?? null;
    this.client = { ...DEFAULT_CLIENT, ...(options.client ?? {}) };
    this.extraManifests = (options.extraManifests ?? []).map((relPath) =>
      assertSafeManifestRelPath(relPath)
    );
    this.label = `bro ${options.peer.name} (${options.base || '/'})`;
  }

  private assertPeerActive(): void {
    if (this.peer.status !== 'active') {
      throw new Error(
        `Peer "${this.peer.name}" is ${this.peer.status}; re-pair before backing up to it`
      );
    }
  }

  private packKey(packId: string): string {
    assertPackId(packId);
    return joinKey(this.storePrefix, 'packs', `${packId}.pack`);
  }

  private indexKey(name: string): string {
    assertSafeIndexName(name);
    return joinKey(this.storePrefix, 'index', name);
  }

  private async openRecallKeys(): Promise<Set<string>> {
    const { listObjectKeysWithOpenRecalls } = await import('@/lib/peer/recall');
    return listObjectKeysWithOpenRecalls(this.peer.id);
  }

  private manifestKey(relPath: string): string {
    assertSafeManifestRelPath(relPath);
    return joinKey(this.base, relPath);
  }

  private async stageLocalFile(
    objectKey: string,
    localFilePath: string,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const localStat = await fs.stat(localFilePath);
    const { withPeerLock } = await import('@/lib/peer/peer-lock');
    // Same locking order as land-file.ts: the ACK route takes the same lock
    // around digest → clear → delete, serializing against this staging write.
    await withPeerLock(this.peer.id, async () => {
      const { clearPeerDeletesForNewLandingUnlocked } = await import('@/lib/peer/retention');
      await clearPeerDeletesForNewLandingUnlocked(this.peer.id, objectKey);
      await assertStagingQuota({
        peerId: this.peer.id,
        quotaBytes: this.peer.quotaBytes,
        additionalBytes: localStat.size,
        replacingObjectKey: objectKey,
      });
      return writeStagedObject(this.peer.id, objectKey, localFilePath);
    });
    signal?.throwIfAborted();
  }

  private async uploadBytes(
    objectKey: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<boolean> {
    const sha256Hex = sha256HexBytes(bytes);
    await withTempBytesFile(bytes, async (filePath) => {
      await this.client.uploadPeerObject(this.peer, objectKey, filePath, {
        sha256Hex,
        bandwidthLimitKbps: this.bandwidthLimitKbps,
        signal,
      });
    });
    return true;
  }

  private async stageBytes(
    objectKey: string,
    bytes: Uint8Array,
    signal?: AbortSignal
  ): Promise<boolean> {
    await withTempBytesFile(bytes, async (filePath) => {
      await this.stageLocalFile(objectKey, filePath, signal);
    });
    return false;
  }

  private async recordPut(objectKey: string, acked: boolean): Promise<void> {
    await recordPeerRunObject({
      historyId: this.historyId,
      peerId: this.peer.id,
      objectKey,
      acked,
    });
  }

  /**
   * Catalog indexes whose pack may be relied on: not the ones from before a
   * disconnect or re-pair that the friend has not confirmed yet, nor packs a run
   * still waits for although their staged copy is gone.
   */
  private async listUsableIndexes(): Promise<StoreObjectInfo[]> {
    const indexes = await listCatalogIndexes(this.peer.id, this.base);
    if (indexes.length === 0) return indexes;
    const since = await readStoredStateUnverifiedSince(this.peer.id);
    const lost =
      this.peer.transport === 'direct'
        ? new Set<string>()
        : await listLostPeerObjects(this.peer.id, `${this.storePrefix}/packs/`);
    return indexes.filter((info) => {
      if (since !== null && info.mtimeMs < since) return false;
      return !lost.has(this.packKey(info.name.replace(/\.idx(?:\.age)?$/, '')));
    });
  }

  /**
   * Packs of this run that an earlier run staged and the friend has not fetched
   * yet: this run is not delivered before they are. Packs that are neither staged
   * nor tracked were acknowledged earlier, so nothing waits for them.
   */
  private async trackReusedPacks(manifestBytes: Uint8Array): Promise<void> {
    const { packs } = parseChunkManifest(manifestBytes);
    const { withPeerLock } = await import('@/lib/peer/peer-lock');
    // The ACK route takes the same lock to mark rows and drop the staged file, so
    // an object is seen here either as staged or as delivered.
    await withPeerLock(this.peer.id, async () => {
      const waiting: string[] = [];
      for (const packId of packs) {
        const { packKey, indexKeys } = packObjectKeys(this.storePrefix, packId);
        for (const key of [packKey, ...indexKeys]) {
          if (await stagedObjectExists(this.peer.id, key)) waiting.push(key);
        }
      }
      await trackWaitingPeerObjects({
        historyId: this.historyId,
        peerId: this.peer.id,
        objectKeys: waiting,
      });
    });
  }

  /** The friend can disconnect while a run is on its way: its reused packs are gone then. */
  private async assertPairingUnchanged(): Promise<void> {
    const row = await db.query.peers.findFirst({
      where: eq(peers.id, this.peer.id),
      columns: { status: true, storedStateUnverifiedSince: true },
    });
    const since = row?.storedStateUnverifiedSince?.getTime() ?? null;
    const before = this.peer.storedStateUnverifiedSince?.getTime() ?? null;
    if (row?.status === 'active' && (since === null || since === before)) return;
    throw new Error(
      `The connection to ${this.peer.name} was closed or renewed during this backup, so parts it relies on may be gone. Run the backup again${row?.status === 'active' ? '' : ' after pairing'}.`
    );
  }

  async listPacks(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    const indexes = await this.listUsableIndexes();
    const byPack = new Map<string, StoreObjectInfo>();
    for (const info of indexes) {
      signal?.throwIfAborted();
      if (!isSafeIndexName(info.name)) continue;
      const packId = info.name.replace(/\.idx(?:\.age)?$/, '');
      try {
        let bytes: Uint8Array = await readCatalogIndex(this.peer.id, this.base, info.name);
        if (isEncryptedIndexName(info.name)) {
          if (this.identities.length === 0) continue;
          bytes = await decryptAgeBytes(bytes, this.identities);
        }
        const index = parseChunkIndex(bytes, {
          packId,
          encryption: isEncryptedIndexName(info.name) ? 'age' : 'none',
        });
        byPack.set(packId, {
          name: packId,
          size: index.packSize,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        // Bad index: skip here so landing's index scan ignores/warns and
        // re-uploads those chunks instead of failing the whole backup.
        continue;
      }
    }
    return [...byPack.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async listIndexes(signal?: AbortSignal): Promise<StoreObjectInfo[]> {
    signal?.throwIfAborted();
    return this.listUsableIndexes();
  }

  async putPack(packId: string, localFilePath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.assertPeerActive();
    const objectKey = this.packKey(packId);
    // Track the object before touching the mailbox/peer so a crash mid-upload
    // still leaves a row for the failed-run cleanup to find and remove.
    await this.recordPut(objectKey, false);
    if (this.peer.transport === 'direct') {
      await this.client.uploadPeerObject(this.peer, objectKey, localFilePath, {
        sha256Hex: packId,
        bandwidthLimitKbps: this.bandwidthLimitKbps,
        signal,
      });
      await this.recordPut(objectKey, true);
    } else {
      // Mailbox ACKs can arrive while/right after staging; never overwrite an
      // ACK that already flipped this row to acked.
      await this.stageLocalFile(objectKey, localFilePath, signal);
    }
    signal?.throwIfAborted();
  }

  async putIndex(name: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.assertPeerActive();
    const objectKey = this.indexKey(name);
    await this.recordPut(objectKey, false);
    if (this.peer.transport === 'direct') {
      await this.uploadBytes(objectKey, bytes, signal);
      await this.recordPut(objectKey, true);
    } else {
      await this.stageBytes(objectKey, bytes, signal);
    }
    signal?.throwIfAborted();
    await writeCatalogIndex(this.peer.id, this.base, name, bytes);
  }

  async readIndex(name: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    assertSafeIndexName(name);
    try {
      return await readCatalogIndex(this.peer.id, this.base, name);
    } catch (error) {
      if (isMissing(error)) throw new ChunkMissingError(name, this.label, 'index');
      throw error;
    }
  }

  async readPackRanges(
    packId: string,
    ranges: readonly PackRange[],
    signal?: AbortSignal
  ): Promise<Uint8Array[]> {
    signal?.throwIfAborted();
    assertPackId(packId);
    if (ranges.length === 0) return [];
    const key = this.packKey(packId);
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-pack-'));
    await fs.chmod(tempRoot, 0o700).catch(() => {});
    try {
      const baseDir = path.join(tempRoot, 'store');
      const packsDir = path.join(baseDir, CHUNK_STORE_DIR, 'packs');
      await fs.mkdir(packsDir, { recursive: true, mode: 0o700 });
      const dest = path.join(packsDir, `${packId}.pack`);
      if (this.peer.transport === 'direct') {
        if (this.peer.status !== 'active') {
          throw new Error(
            `Peer "${this.peer.name}" is ${this.peer.status}; re-pair before restoring from it`
          );
        }
        await this.client.downloadPeerObject(this.peer, key, dest, { signal });
      } else {
        const { stagedObjectExists, peerStagingObjectPath } = await import(
          '@/lib/peer/staging'
        );
        if (await stagedObjectExists(this.peer.id, key)) {
          await fs.copyFile(peerStagingObjectPath(this.peer.id, key), dest);
        } else {
          const { ensureRecall, consumeRecallArtifact } = await import(
            '@/lib/peer/recall'
          );
          const { PeerRecallPendingError } = await import(
            '@/lib/peer/recall-pending'
          );
          const recall = await ensureRecall({
            peerId: this.peer.id,
            objectKey: key,
            historyId: this.historyId || null,
            expectedSha256: packId,
          });
          if (recall.status === 'ready') {
            await consumeRecallArtifact(recall.id, this.peer.id, dest);
          } else if (this.peer.status !== 'active') {
            throw new Error(
              `Peer "${this.peer.name}" is ${this.peer.status}; re-pair before restoring from it`
            );
          } else {
            throw new PeerRecallPendingError(
              recall.id,
              `Waiting for ${this.peer.name} to send the pack`
            );
          }
        }
      }
      const actual = await sha256File(dest);
      if (actual !== packId) {
        throw new Error(
          `Chunk pack ${packId} integrity check failed: expected sha256 ${packId}, got ${actual}`
        );
      }
      const local = createLocalChunkStore({ baseDir });
      return await local.readPackRanges(packId, ranges, signal);
    } finally {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  async filterDeletablePackIds(
    packIds: string[],
    signal?: AbortSignal
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const openRecalls = await this.openRecallKeys();
    return packIds.filter((packId) => {
      assertPackId(packId);
      const packKey = this.packKey(packId);
      // A restore recall may still need the pack or its index: skipping the
      // whole pack pair keeps the catalog index and the remote pack in sync.
      return !(
        openRecalls.has(packKey) ||
        openRecalls.has(this.indexKey(`${packId}.idx`)) ||
        openRecalls.has(this.indexKey(`${packId}.idx.age`))
      );
    });
  }

  async filterDeletableIndexNames(
    names: string[],
    signal?: AbortSignal
  ): Promise<string[]> {
    signal?.throwIfAborted();
    const openRecalls = await this.openRecallKeys();
    return names.filter((name) => {
      assertSafeIndexName(name);
      const packId = name.replace(/\.idx(?:\.age)?$/, '');
      const key = this.indexKey(name);
      // Never drop the catalog index while its pack (or the index itself) is
      // still under an open recall.
      return !(openRecalls.has(key) || openRecalls.has(this.packKey(packId)));
    });
  }

  async deletePacks(packIds: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const packId of packIds) assertPackId(packId);
    const deletable = await this.filterDeletablePackIds(packIds, signal);
    if (deletable.length === 0) return;
    const keys = deletable.map((packId) => this.packKey(packId));
    const outcome = await deletePeerObjectKeys({
      peer: this.peer,
      keys,
      client: this.client,
      signal,
    });
    if (outcome.failed.length > 0) {
      throw new Error(
        `Failed to delete ${outcome.failed.length} pack(s) from peer ${this.peer.name}: ${outcome.failed[0]!.error}`
      );
    }
  }

  async deleteIndexes(names: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    for (const name of names) assertSafeIndexName(name);
    const deletable = await this.filterDeletableIndexNames(names, signal);
    const keyToNames = new Map<string, string[]>();
    for (const name of deletable) {
      const key = this.indexKey(name);
      const list = keyToNames.get(key);
      if (list) list.push(name);
      else keyToNames.set(key, [name]);
    }
    if (keyToNames.size === 0) return;
    const outcome = await deletePeerObjectKeys({
      peer: this.peer,
      keys: [...keyToNames.keys()],
      client: this.client,
      signal,
    });
    for (const key of outcome.deletedKeys) {
      const catalogNames = keyToNames.get(key) ?? [];
      for (const name of catalogNames) {
        await deleteCatalogIndex(this.peer.id, this.base, name);
      }
    }
    await pruneEmptyCatalogDirs(this.peer.id, this.base).catch(() => {});
    if (outcome.failed.length > 0) {
      throw new Error(
        `Failed to delete ${outcome.failed.length} index(es) from peer ${this.peer.name}: ${outcome.failed[0]!.error}`
      );
    }
  }

  async putManifest(relPath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.assertPeerActive();
    assertSafeManifestRelPath(relPath);
    await this.assertPairingUnchanged();
    const objectKey = this.manifestKey(relPath);
    if (this.peer.transport !== 'direct') await this.trackReusedPacks(bytes);
    await this.recordPut(objectKey, false);
    if (this.peer.transport === 'direct') {
      await this.uploadBytes(objectKey, bytes, signal);
      await this.recordPut(objectKey, true);
    } else {
      await this.stageBytes(objectKey, bytes, signal);
    }
    signal?.throwIfAborted();
    await writeCatalogManifest(this.peer.id, this.base, relPath, bytes);
  }

  async readManifest(relPath: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    assertSafeManifestRelPath(relPath);
    try {
      return await readCatalogManifest(this.peer.id, this.base, relPath);
    } catch (error) {
      if (isMissing(error)) {
        const missing = new Error(
          `Chunk manifest ${relPath} not found in ${this.label}`
        ) as NodeJS.ErrnoException;
        missing.code = 'ENOENT';
        throw missing;
      }
      throw error;
    }
  }

  async listManifests(signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    const rows = await db
      .select({
        artifactPath: backupHistory.artifactPath,
        configSnapshot: backupHistory.configSnapshot,
      })
      .from(backupHistory)
      .where(
        and(
          eq(backupHistory.configId, this.configId),
          eq(backupHistory.status, 'success'),
          eq(backupHistory.artifactRemoved, false)
        )
      );
    const manifests = new Set<string>();
    const prefix = this.base ? `${this.base}/` : '';
    const deletedRows = await db
      .select({ objectKey: peerDeletes.objectKey })
      .from(peerDeletes)
      .where(eq(peerDeletes.peerId, this.peer.id))
      .catch(() => [] as Array<{ objectKey: string }>);
    const deletedKeys = new Set(deletedRows.map((row) => row.objectKey));
    for (const row of rows) {
      signal?.throwIfAborted();
      if (!row.artifactPath) continue;
      const baseName = row.artifactPath.split(/[\\/]/).filter(Boolean).pop() || '';
      const looksManifest = isChunkManifestName(baseName);
      let dedup = false;
      if (row.configSnapshot) {
        let snapshot: { enableDedup?: unknown };
        try {
          snapshot = JSON.parse(row.configSnapshot) as { enableDedup?: unknown };
        } catch (error) {
          // Fail closed: an unreadable snapshot could belong to a dedup run
          // whose manifest keeps packs alive; skipping it could let GC delete
          // live data.
          throw new Error(
            `Cannot read config snapshot of history row for ${this.configId} in ${this.label}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        dedup = snapshot.enableDedup === true;
      }
      if (!dedup) {
        if (looksManifest) {
          throw new Error(
            `Cannot classify deduplicated history artifact ${row.artifactPath} in ${this.label}; refusing to guess the live manifest set`
          );
        }
        continue;
      }
      const ref = parsePeerArtifactPath(row.artifactPath);
      if (!ref || ref.peerId !== this.peer.id) continue;
      if (!ref.objectKey.startsWith(prefix)) continue;
      // Retention queued this manifest for deletion: it is no longer live
      // even though the history row is only marked removed after the ACK.
      if (deletedKeys.has(ref.objectKey)) continue;
      const relPath = ref.objectKey.slice(prefix.length);
      if (!relPath || relPath.split('/').length > 2) continue;
      try {
        assertSafeManifestRelPath(relPath);
      } catch {
        continue;
      }
      manifests.add(relPath);
    }
    for (const relPath of this.extraManifests) manifests.add(relPath);
    return [...manifests].sort();
  }

  async sweepTemp(olderThanMs: number, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    return sweepCatalogTemp(this.peer.id, this.base, olderThanMs, signal);
  }

  async dispose(): Promise<void> {
    // No cached handles to release.
  }
}

export function createPeerChunkStore(options: PeerChunkStoreOptions): PeerChunkStore {
  return new PeerChunkStore(options);
}
