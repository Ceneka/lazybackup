/**
 * Materialize a deduplicated artifact (chunk manifest) back into a plain `.gz`
 * file for restore, or an `.age` wrapper for download of encrypted backups.
 *
 * The chunk store base is deduced from the manifest itself (`manifest.store`
 * relative to the manifest folder) so callers only need the artifact path /
 * endpoint they already have from the history row.
 */
import * as age from 'age-encryption';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { peers, servers, s3Profiles } from '@/lib/db/schema';
import { createHash, randomBytes } from 'crypto';
import { encryptLocalFile } from '@/lib/crypto/files';
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  CHUNK_STORE_DIR,
  MAX_INDEX_BYTES,
  MAX_MANIFEST_BYTES,
  assertSafeManifestRelPath,
  createIndexCachedChunkStore,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  deriveLocalManifestLocation,
  deriveRemoteManifestLocation,
  deriveS3ManifestLocation,
  indexCacheLogLine,
  indexFileName,
  isChunkManifestName,
  isChunkMissingError,
  isEncryptedIndexName,
  isSafeIndexName,
  manifestStoreResolvesToStore,
  packIdFromIndexName,
  planChunkedArtifact,
  writeChunkedArtifactPlan,
  parseChunkIndex,
  parseChunkManifest,
  readBoundedS3Body,
  summarizeChunkManifest,
  type ChunkIndex,
  type ChunkManifest,
  type ChunkManifestSummary,
  type ChunkStore,
  type RawRangeReader,
  type RawSizesSource,
} from '@/lib/dedup';
import { readFileBounded } from '@/lib/dedup/store';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { sha256File } from '@/lib/peer/digest';
import { PeerRecallPendingError } from '@/lib/peer/recall-pending';
import {
  parseS3ArtifactPath,
  withS3Client,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
  type Server,
} from '@/lib/ssh';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';
import { streamRemoteCommandToFile } from '@/lib/ssh/stream-command';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { Readable } from 'stream';
import {
  isRestoreError,
  mapS3DownloadError,
  restoreRequestError,
} from './restore-errors';
import { settleChangedManifest } from './changed-artifact';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

export type MaterializeDedupArtifactOptions = {
  artifactPath: string;
  destinationKind?: string | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
  destinationServer?: ServerRow | null;
  /** Expected SHA-256 of the manifest bytes (history artifactSha256). */
  expectedSha256?: string | null;
  /**
   * True/default: return the plain `.gz` (decrypting encrypted manifests).
   * False (download): an encrypted manifest is re-wrapped as `<archive>.age`.
   */
  decrypt?: boolean;
  /** The run's snapshot enableDedup flag; required to treat a path as manifest. */
  enableDedup?: boolean | null;
  /** Run history id (peer recalls/retry context). */
  historyId?: string | null;
  /** Backup config that owns the run (scopes the S3/SSH index cache; none without it). */
  configId?: string | null;
  /**
   * Partial plan for selective reads: only these manifest chunk positions are
   * resolved. On Bro Space peers only the packs holding them are recalled.
   */
  neededChunkIndices?: readonly number[];
  /**
   * Bro Space only: fetch packs on demand from `readPackRanges` instead of
   * downloading every needed pack up front (used by archive index building so
   * only packs holding requested tar headers are recalled).
   */
  lazyPacks?: boolean;
  signal?: AbortSignal;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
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

function joinPeerKey(...parts: string[]): string {
  return parts
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

/**
 * Derive the destination base and manifest-relative path from the manifest
 * object key. `store` says whether the manifest sits at the base (`.`) or in
 * one version folder (`../`), which fixes the depth.
 */
function derivePeerManifestLocation(
  objectKey: string,
  manifest: ChunkManifest
): { base: string; relPath: string } | null {
  const depth =
    manifest.store === CHUNK_STORE_DIR
      ? 1
      : manifest.store === `../${CHUNK_STORE_DIR}`
        ? 2
        : null;
  if (!depth) return null;
  const segments = objectKey.split('/');
  if (segments.length < depth) return null;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\')) {
      return null;
    }
  }
  const relSegments = segments.slice(-depth);
  const baseSegments = segments.slice(0, -depth);
  const relPath = relSegments.join('/');
  try {
    assertSafeManifestRelPath(relPath);
  } catch {
    return null;
  }
  if (!manifestStoreResolvesToStore(relPath, manifest.store)) return null;
  return { base: baseSegments.join('/'), relPath };
}

type PreparedPeerDedup = {
  tempDir: string;
  manifestBytes: Uint8Array;
  manifest: ChunkManifestSummary;
  manifestRelPath: string;
  store: ChunkStore;
  identities: string[] | undefined;
};

type LoadedPeerIndex = {
  name: string;
  packId: string;
  encrypted: boolean;
  index: ChunkIndex;
  rawBytes: Uint8Array;
};

async function preparePeerDedupStore(
  options: MaterializeDedupArtifactOptions,
  artifactPath: string
): Promise<PreparedPeerDedup> {
  const parsed = parsePeerArtifactPath(artifactPath);
  if (!parsed) {
    throw restoreRequestError(
      `Invalid peer artifact path: ${artifactPath}`,
      'artifact-missing'
    );
  }
  const peer = options.destinationPeer;
  if (!peer) {
    throw restoreRequestError(
      'Destination peer is missing; cannot download artifact',
      'destination-missing'
    );
  }
  const { peerId, objectKey } = parsed;
  const signal = options.signal;
  const expectedSha256 = options.expectedSha256 ?? null;
  const peerRecall = await import('@/lib/peer/recall');
  const peerStaging = await import('@/lib/peer/staging');
  const peerClient = await import('@/lib/peer/client');
  const peerRetention = await import('@/lib/peer/retention');
  const catalog = await import('@/lib/peer/dedup-catalog');
  await peerRetention.assertPeerArtifactRestorable(
    artifactPath,
    options.historyId ?? null
  );

  let label = `bro ${peer.name}`;
  const revokedError = () =>
    restoreRequestError(
      `Peer "${peer.name}" is ${peer.status}; re-pair before restoring from it`,
      'not-restorable'
    );

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-peer-'));
  await fs.chmod(tempDir, 0o700).catch(() => {});
  let counter = 0;
  const nextFetchPath = (suffix: string) =>
    path.join(tempDir, `fetch-${counter++}-${suffix || randomBytes(4).toString('hex')}`);
  let identities: string[] | undefined;
  const getIdentities = async (): Promise<string[]> => {
    if (!identities) identities = await requireDecryptIdentities();
    return identities;
  };

  const fetchSingleToFile = async (
    key: string,
    destPath: string,
    fetchOptions: {
      expectedSha256?: string | null;
      historyId?: string | null;
      pendingMessage: string;
    }
  ): Promise<void> => {
    signal?.throwIfAborted();
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    if (peer.transport === 'direct') {
      if (peer.status !== 'active') throw revokedError();
      await peerClient.downloadPeerObject(peer, key, destPath, { signal });
      return;
    }
    if (await peerStaging.stagedObjectExists(peerId, key)) {
      await fs.copyFile(peerStaging.peerStagingObjectPath(peerId, key), destPath);
      return;
    }
    const recall = await peerRecall.ensureRecall({
      peerId,
      objectKey: key,
      historyId: fetchOptions.historyId ?? null,
      expectedSha256: fetchOptions.expectedSha256 ?? null,
    });
    signal?.throwIfAborted();
    if (recall.status === 'ready') {
      await peerRecall.consumeRecallArtifact(recall.id, peerId, destPath);
      return;
    }
    if (peer.status !== 'active') throw revokedError();
    signal?.throwIfAborted();
    throw new PeerRecallPendingError(recall.id, fetchOptions.pendingMessage);
  };

  try {
    // 1. Manifest: catalog copy (verified before parsing) or fetch it from
    // the friend (fresh instance after disaster recovery).
    let manifestBytes: Uint8Array | null = null;
    let base = '';
    let manifestRelPath = '';
    const found = await catalog
      .findCatalogManifestForObjectKey(peerId, objectKey)
      .catch(() => null);
    if (found) {
      try {
        manifestBytes = await catalog.readCatalogManifest(
          peerId,
          found.base,
          found.relPath
        );
        base = found.base;
        manifestRelPath = found.relPath;
      } catch (error) {
        if (!isMissingFsError(error)) throw error;
        manifestBytes = null;
      }
    }
    if (!manifestBytes) {
      const manifestFetchPath = nextFetchPath('manifest');
      await fetchSingleToFile(objectKey, manifestFetchPath, {
        expectedSha256,
        historyId: options.historyId ?? null,
        pendingMessage: `Waiting for ${peer.name} to send the manifest`,
      });
      try {
        manifestBytes = await readFileBounded(
          manifestFetchPath,
          MAX_MANIFEST_BYTES,
          `Chunk manifest ${artifactPath}`
        );
      } finally {
        await fs.rm(manifestFetchPath, { force: true }).catch(() => {});
      }
      verifyManifestBytes(manifestBytes, artifactPath, expectedSha256, { strict: true });
      const fetchedManifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const derived = derivePeerManifestLocation(objectKey, fetchedManifest);
      if (!derived) throw invalidStoreLocation(artifactPath, fetchedManifest.store);
      base = derived.base;
      manifestRelPath = derived.relPath;
      await catalog.writeCatalogManifest(peerId, base, manifestRelPath, manifestBytes);
    }
    verifyManifestBytes(manifestBytes, artifactPath, expectedSha256, { strict: true });
    const manifest = parseManifestOrThrow(manifestBytes, artifactPath);
    if (!manifestStoreResolvesToStore(manifestRelPath, manifest.store)) {
      throw invalidStoreLocation(artifactPath, manifest.store);
    }
    label = `bro ${peer.name} (${base || '/'})`;
    const encrypted = manifest.encryption === 'age';
    const storePrefix = joinPeerKey(base, CHUNK_STORE_DIR);

    const parsePeerIndex = async (
      name: string,
      rawBytes: Uint8Array
    ): Promise<LoadedPeerIndex> => {
      const packId = packIdFromIndexName(name);
      if (!packId) throw new Error(`Invalid chunk index name: ${name}`);
      const indexEncrypted = isEncryptedIndexName(name);
      let bytes: Uint8Array = rawBytes;
      if (indexEncrypted) {
        const ids = await getIdentities();
        bytes = await decryptAgeBytes(rawBytes, ids);
        if (bytes.byteLength > MAX_INDEX_BYTES) {
          throw new Error(
            `Chunk index ${name} exceeds maximum size of ${MAX_INDEX_BYTES} bytes`
          );
        }
      }
      const index = parseChunkIndex(bytes, {
        packId,
        encryption: indexEncrypted ? 'age' : 'none',
      });
      return {
        name,
        packId,
        encrypted: indexEncrypted,
        index,
        rawBytes,
      };
    };

    // 2. Locations from the sender catalog indexes.
    const loaded = new Map<string, LoadedPeerIndex>();
    const catalogIndexes = await catalog.listCatalogIndexes(peerId, base);
    for (const info of catalogIndexes) {
      signal?.throwIfAborted();
      if (!isSafeIndexName(info.name)) continue;
      if (isEncryptedIndexName(info.name) !== encrypted) continue;
      try {
        const raw = await catalog.readCatalogIndex(peerId, base, info.name);
        const parsedIndex = await parsePeerIndex(info.name, raw);
        loaded.set(info.name, parsedIndex);
      } catch (error) {
        if (signal?.aborted) throw error;
        // Unreadable catalog index: ignored like other stores unless a
        // manifest chunk ends up unresolved (hint fetch re-downloads it).
      }
    }

    const manifestIds = options.neededChunkIndices
      ? new Set(
          options.neededChunkIndices.map((index) => {
            if (!Number.isInteger(index) || index < 0 || index >= manifest.chunks.length) {
              throw new Error(
                `Invalid needed chunk index ${String(index)} for ${artifactPath} (${manifest.chunks.length} chunks)`
              );
            }
            return manifest.chunks[index]!;
          })
        )
      : new Set(manifest.chunks);
    const manifestIdList = [...manifestIds];
    const resolveLocations = (): Map<
      string,
      { packId: string; offset: number; length: number }
    > => {
      const locations = new Map<
        string,
        { packId: string; offset: number; length: number }
      >();
      const sorted = [...loaded.values()].sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of sorted) {
        for (const [id, offset, length] of entry.index.chunks) {
          if (!manifestIds.has(id) || locations.has(id)) continue;
          locations.set(id, { packId: entry.packId, offset, length });
        }
      }
      return locations;
    };
    let locations = resolveLocations();

    // 3. Disaster recovery: fetch hinted pack indexes from the peer, verify
    // them (age authentication + strict parser + pack field), and save them
    // to the catalog. All hints are attempted so one offline pack does not
    // hide another.
    const pendingIndexRecalls: Array<{ recallId: string; packId: string }> = [];
    const hintErrors: unknown[] = [];
    let attemptedHints = 0;
    for (const packId of manifest.packs) {
      signal?.throwIfAborted();
      if (manifestIdList.every((id) => locations.has(id))) break;
      const name = indexFileName(packId, encrypted);
      if (loaded.has(name)) continue;
      attemptedHints += 1;
      const indexKey = joinPeerKey(storePrefix, 'index', name);
      let tempFile: string | null = null;
      try {
        tempFile = nextFetchPath(`index-${packId}.bin`);
        if (
          peer.transport === 'mailbox' &&
          !(await peerStaging.stagedObjectExists(peerId, indexKey))
        ) {
          const recall = await peerRecall.ensureRecall({
            peerId,
            objectKey: indexKey,
            historyId: options.historyId ?? null,
            expectedSha256: null,
          });
          if (recall.status !== 'ready') {
            pendingIndexRecalls.push({ recallId: recall.id, packId });
            continue;
          }
          await peerRecall.consumeRecallArtifact(recall.id, peerId, tempFile);
        } else {
          await fetchSingleToFile(indexKey, tempFile, {
            expectedSha256: null,
            historyId: options.historyId ?? null,
            pendingMessage: `Waiting for ${peer.name} to send the pack index ${name}`,
          });
        }
        const raw = await readFileBounded(
          tempFile,
          MAX_INDEX_BYTES,
          `Chunk index ${name} in ${label}`
        );
        await fs.rm(tempFile, { force: true }).catch(() => {});
        tempFile = null;
        const parsedIndex = await parsePeerIndex(name, raw);
        loaded.set(name, parsedIndex);
        await catalog.writeCatalogIndex(peerId, base, name, raw);
        locations = resolveLocations();
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof peerRecall.PeerRecallFailedError) {
          hintErrors.push(error);
          continue;
        }
        if (error instanceof peerRecall.PeerRecallBlockedError) {
          // Stale/deleted hint: another hinted pack may still resolve chunks.
          continue;
        }
        if (error instanceof PeerRecallPendingError) {
          pendingIndexRecalls.push({ recallId: error.recallId, packId });
          continue;
        }
        if (/404|not found|no such|missing/i.test(describeError(error))) {
          continue;
        }
        hintErrors.push(error);
      } finally {
        if (tempFile) await fs.rm(tempFile, { force: true }).catch(() => {});
      }
    }

    locations = resolveLocations();
    const missingId = manifestIdList.find((id) => !locations.has(id));
    if (missingId) {
      if (pendingIndexRecalls.length > 0) {
        signal?.throwIfAborted();
        if (peer.status !== 'active') throw revokedError();
        signal?.throwIfAborted();
        throw new PeerRecallPendingError(
          pendingIndexRecalls[0]!.recallId,
          `Waiting for ${peer.name} to send ${pendingIndexRecalls.length} of ${Math.max(
            attemptedHints,
            pendingIndexRecalls.length
          )} pack indexes`
        );
      }
      if (hintErrors.length > 0) throw hintErrors[0];
      throw new Error(
        `Chunk ${missingId} referenced by ${manifestRelPath} is missing from ${label}`
      );
    }

    const neededPackIds = [
      ...new Set([...locations.values()].map((loc) => loc.packId)),
    ].sort();
    const neededIndexByPack = new Map<string, LoadedPeerIndex>();
    for (const packId of neededPackIds) {
      const entry = loaded.get(indexFileName(packId, encrypted));
      if (!entry) {
        throw new Error(
          `Chunk index for pack ${packId} is missing from ${label}`
        );
      }
      neededIndexByPack.set(packId, entry);
    }

    // 4. Packs: staged copies, direct downloads (verified sha256 = pack id),
    // or mailbox recalls with expected_sha256 = pack id. Ready recalls are
    // consumed only once every needed pack is ready, so a pending restore
    // never discards a spool it would need on the next attempt.
    const localBaseDir = path.join(tempDir, 'store');
    const localStore = createLocalChunkStore({ baseDir: localBaseDir, label });
    const packsDir = path.join(localBaseDir, CHUNK_STORE_DIR, 'packs');
    await fs.mkdir(packsDir, { recursive: true, mode: 0o700 });
    const packDest = (packId: string) => path.join(packsDir, `${packId}.pack`);
    const packKey = (packId: string) =>
      joinPeerKey(storePrefix, 'packs', `${packId}.pack`);

    const lazyPackMode = options.lazyPacks === true && !options.neededChunkIndices;
    if (lazyPackMode) {
      const packSizes = new Map<string, number>();
      for (const entry of loaded.values()) {
        packSizes.set(entry.packId, entry.index.packSize);
      }
      const packFetches = new Map<string, Promise<void>>();
      const fetchPack = async (packId: string): Promise<void> => {
        signal?.throwIfAborted();
        const dest = packDest(packId);
        await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        const key = packKey(packId);
        if (peer.transport === 'mailbox') {
          if (await peerStaging.stagedObjectExists(peerId, key)) {
            await fs.copyFile(peerStaging.peerStagingObjectPath(peerId, key), dest);
          } else {
            const recall = await peerRecall.ensureRecall({
              peerId,
              objectKey: key,
              historyId: options.historyId ?? null,
              expectedSha256: packId,
            });
            signal?.throwIfAborted();
            if (recall.status === 'ready') {
              await peerRecall.consumeRecallArtifact(recall.id, peerId, dest);
            } else {
              if (peer.status !== 'active') throw revokedError();
              signal?.throwIfAborted();
              throw new PeerRecallPendingError(
                recall.id,
                `Waiting for ${peer.name} to send pack ${packId.slice(0, 12)}…`
              );
            }
          }
        } else {
          if (peer.status !== 'active') throw revokedError();
          await peerClient.downloadPeerObject(peer, key, dest, { signal });
        }
        const actual = await sha256File(dest);
        if (actual !== packId) {
          await fs.rm(dest, { force: true }).catch(() => {});
          throw restoreRequestError(
            `Chunk pack ${packId} integrity check failed: expected sha256 ${packId}, got ${actual}`,
            'not-restorable'
          );
        }
        const expectedSize = packSizes.get(packId);
        if (expectedSize != null) {
          const st = await fs.stat(dest);
          if (st.size !== expectedSize) {
            await fs.rm(dest, { force: true }).catch(() => {});
            throw restoreRequestError(
              `Chunk pack ${packId} size ${st.size} does not match index packSize ${expectedSize}`,
              'not-restorable'
            );
          }
        }
      };
      const ensurePack = async (packId: string): Promise<void> => {
        let pending = packFetches.get(packId);
        if (!pending) {
          pending = fetchPack(packId).catch((error) => {
            packFetches.delete(packId);
            throw error;
          });
          packFetches.set(packId, pending);
        }
        await pending;
      };
      const lazyStore: ChunkStore = {
        label: localStore.label,
        listPacks: async () => {
          const packs: Array<{ name: string; size: number; mtimeMs: number }> = [];
          for (const [name, size] of packSizes) {
            packs.push({ name, size, mtimeMs: 0 });
          }
          return packs;
        },
        listIndexes: async () =>
          [...loaded.values()].map((entry) => ({
            name: entry.name,
            size: entry.rawBytes.byteLength,
            mtimeMs: 0,
          })),
        readIndex: async (name: string) => {
          const entry = loaded.get(name);
          if (!entry) throw new Error(`Chunk index ${name} is missing from ${label}`);
          return entry.rawBytes;
        },
        readPackRanges: async (packId, ranges, rangeSignal) => {
          await ensurePack(packId);
          return localStore.readPackRanges(packId, ranges, rangeSignal);
        },
        putPack: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        putIndex: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        deletePacks: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        deleteIndexes: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        putManifest: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        readManifest: async () => {
          throw new Error('Peer lazy store is read-only');
        },
        listManifests: async () => [],
        sweepTemp: async () => 0,
        dispose: async () => {
          await localStore.dispose();
        },
      };
      return {
        tempDir,
        manifestBytes,
        manifest: summarizeChunkManifest(manifest),
        manifestRelPath,
        store: lazyStore,
        identities,
      };
    }

    if (peer.transport === 'mailbox') {
      const stagedPackIds: string[] = [];
      const recallActions: Array<{
        packId: string;
        recallId: string;
        status: string;
      }> = [];
      for (const packId of neededPackIds) {
        signal?.throwIfAborted();
        const key = packKey(packId);
        if (await peerStaging.stagedObjectExists(peerId, key)) {
          stagedPackIds.push(packId);
          continue;
        }
        const recall = await peerRecall.ensureRecall({
          peerId,
          objectKey: key,
          historyId: options.historyId ?? null,
          expectedSha256: packId,
        });
        recallActions.push({ packId, recallId: recall.id, status: recall.status });
      }
      const notReady = recallActions.filter((action) => action.status !== 'ready');
      if (notReady.length > 0) {
        signal?.throwIfAborted();
        if (peer.status !== 'active') throw revokedError();
        signal?.throwIfAborted();
        throw new PeerRecallPendingError(
          notReady[0]!.recallId,
          `Waiting for ${peer.name} to send ${notReady.length} of ${recallActions.length} packs`
        );
      }
      for (const packId of stagedPackIds) {
        const dest = packDest(packId);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.copyFile(
          peerStaging.peerStagingObjectPath(peerId, packKey(packId)),
          dest
        );
      }
      for (const action of recallActions) {
        await peerRecall.consumeRecallArtifact(
          action.recallId,
          peerId,
          packDest(action.packId)
        );
      }
    } else {
      if (peer.status !== 'active') throw revokedError();
      for (const packId of neededPackIds) {
        signal?.throwIfAborted();
        const dest = packDest(packId);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await peerClient.downloadPeerObject(peer, packKey(packId), dest, {
          signal,
        });
      }
    }

    for (const packId of neededPackIds) {
      signal?.throwIfAborted();
      const dest = packDest(packId);
      const actual = await sha256File(dest);
      if (actual !== packId) {
        throw restoreRequestError(
          `Chunk pack ${packId} integrity check failed: expected sha256 ${packId}, got ${actual}`,
          'not-restorable'
        );
      }
      const entry = neededIndexByPack.get(packId)!;
      const st = await fs.stat(dest);
      if (st.size !== entry.index.packSize) {
        throw restoreRequestError(
          `Chunk pack ${packId} size ${st.size} does not match index packSize ${entry.index.packSize}`,
          'not-restorable'
        );
      }
      await localStore.putIndex(entry.name, entry.rawBytes);
    }

    return {
      tempDir,
      manifestBytes,
      manifest: summarizeChunkManifest(manifest),
      manifestRelPath,
      store: localStore,
      identities,
    };
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

function normalizeServer(server: ServerRow): Server {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

function s3ProfileFromRow(row: S3ProfileRow): S3ProfileConfig {
  return {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.accessKeyId,
    secretAccessKey: row.secretAccessKey,
    forcePathStyle: row.forcePathStyle ?? true,
    allowPrivateEndpoint: row.allowPrivateEndpoint ?? false,
  };
}

/**
 * True when an artifact is a deduplicated chunk manifest: the run's snapshot
 * says dedup was enabled AND the basename has the manifest suffix. A plain
 * backup whose path merely ends in `.chunks.json` must stay a normal artifact.
 */
export function isChunkManifestArtifactPath(
  artifactPath: string,
  enableDedup?: boolean | null
): boolean {
  if (enableDedup !== true) return false;
  const base = artifactPath.split(/[\\/]/).filter(Boolean).pop() || '';
  return isChunkManifestName(base);
}

function parseManifestOrThrow(bytes: Uint8Array, artifactPath: string): ChunkManifest {
  try {
    return parseChunkManifest(bytes);
  } catch (error) {
    throw restoreRequestError(
      `Cannot restore deduplicated backup ${artifactPath}: ${describeError(error)}`,
      'not-restorable'
    );
  }
}

function invalidStoreLocation(artifactPath: string, detail?: string): Error {
  return restoreRequestError(
    `Invalid chunk manifest store location for ${artifactPath}${detail ? `: ${detail}` : ''}`,
    'not-restorable'
  );
}

function verifyManifestBytes(
  manifestBytes: Uint8Array,
  artifactPath: string,
  expectedSha256?: string | null,
  options: { strict?: boolean } = {}
): void {
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
    throw restoreRequestError(
      `Chunk manifest ${artifactPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
      'not-restorable'
    );
  }
  if (expectedSha256 != null) {
    const expected = expectedSha256.trim().toLowerCase();
    const actual = createHash('sha256').update(manifestBytes).digest('hex');
    if (expected !== actual) {
      if (!options.strict) {
        settleChangedManifest(artifactPath, expected, actual, () =>
          parseManifestOrThrow(manifestBytes, artifactPath)
        );
        return;
      }
      throw restoreRequestError(
        `Chunk manifest integrity check failed for ${artifactPath}: expected sha256 ${expected}, got ${actual}`,
        'not-restorable'
      );
    }
  }
}

async function readS3ManifestBytes(
  profile: S3ProfileConfig,
  key: string,
  artifactPath: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  try {
    return await withS3Client(profile, async (client) => {
      const result = await client.send(
        new GetObjectCommand({ Bucket: profile.bucket, Key: key }),
        { abortSignal: signal }
      );
      if (!result.Body) {
        throw new Error(`Empty body for s3://${profile.bucket}/${key}`);
      }
      if (
        typeof result.ContentLength === 'number' &&
        result.ContentLength > MAX_MANIFEST_BYTES
      ) {
        throw new Error(
          `Chunk manifest ${artifactPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (${result.ContentLength} bytes)`
        );
      }
      return await readBoundedS3Body(
        result.Body,
        MAX_MANIFEST_BYTES,
        `Chunk manifest ${artifactPath}`
      );
    });
  } catch (error) {
    throw mapS3DownloadError(error, artifactPath);
  }
}

function assertServerDestPullable(server: ServerRow | null | undefined): ServerRow {
  if (!server) {
    throw restoreRequestError(
      'Destination server is missing; cannot pull the restore artifact',
      'destination-missing'
    );
  }
  if (server.authType !== 'key') {
    throw restoreRequestError(
      `Restore from this SSH destination needs an SSH key on ${server.name?.trim() || 'the dest server'} (password-only cannot pull the artifact).`,
      'not-restorable'
    );
  }
  return server;
}

function mapMaterializeError(error: unknown, artifactPath: string): Error {
  if (isRestoreError(error)) return error;
  const message = describeError(error);
  if (isChunkMissingError(error) || /is missing from/i.test(message)) {
    return restoreRequestError(message, 'artifact-missing');
  }
  if (/Failed to decrypt|identities are required|could not be decrypted|sealed chunk metadata/i.test(message)) {
    return restoreRequestError(message, 'decrypt-failed');
  }
  if (
    /Invalid chunk manifest|Invalid chunk index|Failed to decrypt|identities are required|could not be decrypted|sealed chunk metadata|integrity check failed|does not match index packSize|exceeds maximum size|exceeded maximum|too large/i.test(
      message
    )
  ) {
    return restoreRequestError(message, 'not-restorable');
  }
  return error instanceof Error ? error : new Error(message);
}

export type DedupArtifactSource = {
  archiveName: string;
  /** The manifest without its chunk list (the plan keeps compact ids). */
  manifest: ChunkManifestSummary;
  /** SHA-256 of the manifest bytes (anchors the plan). */
  manifestSha256: string;
  /** Stored blob bytes one pass reads from the chunk store. */
  storedBytes: number;
  /** Plaintext size after gunzip (sealed for encrypted manifests). */
  rawSize: number;
  encrypted: boolean;
  /** Exact byte length `open()` emits when known (unencrypted manifests). */
  emittedBytes: number | null;
  /**
   * Stream the materialized plain `.gz` (decrypted for age manifests). Each
   * call is one verified pass over the chunk store; errors destroy the stream
   * with the same restore error a staged materialization would throw.
   */
  open: (
    signal?: AbortSignal,
    options?: { onChunk?: (position: number, rawBytes: Buffer) => void }
  ) => Readable;
  /** Random-access reader over the uncompressed artifact (needs per-chunk raw sizes). */
  createRawRangeReader: (rawSizes: RawSizesSource) => RawRangeReader;
  /** Release the S3 lease / SSH session / identity file / peer temp store. */
  dispose: () => Promise<void>;
  /** `Index cache: …` line for S3/SSH destinations (null for local/peer). */
  indexCacheLog?: string | null;
};

/**
 * Open a deduplicated artifact for streaming: read + verify the manifest from
 * its endpoint (local, S3, SSH destination, Bro peer), plan every chunk, and
 * keep the endpoint resources alive until `dispose()`. Planning errors
 * (missing chunk, bad index, missing identities, invalid manifest, pending
 * Bro recall) are thrown here, before any byte is emitted.
 */
export async function openDedupArtifactSource(
  options: MaterializeDedupArtifactOptions
): Promise<DedupArtifactSource> {
  const artifactPath = options.artifactPath;
  const kind = options.destinationKind || 'local';
  if (!isChunkManifestArtifactPath(artifactPath, options.enableDedup)) {
    throw restoreRequestError(
      `Not a deduplicated backup manifest: ${artifactPath}`,
      'invalid-request'
    );
  }
  options.signal?.throwIfAborted();

  let tempDir: string | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let ssh: SshSession | null = null;
  let store: ChunkStore | null = null;
  let identities: string[] | undefined;
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await store?.dispose?.().catch(() => {});
    await cleanupIdentity?.().catch(() => {});
    ssh?.dispose();
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  try {
    let manifestBytes: Uint8Array;
    // Summaries only: the plan re-parses the verified bytes into compact ids,
    // so no parsed chunk list lives beside it during planning or streaming.
    let manifest: ChunkManifestSummary;
    let manifestRelPath: string;

    if (kind === 'local') {
      const manifestPath = path.resolve(artifactPath);
      try {
        manifestBytes = await readFileBounded(
          manifestPath,
          MAX_MANIFEST_BYTES,
          `Chunk manifest ${artifactPath}`
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw restoreRequestError(
            `Backup artifact not found on disk: ${artifactPath}`,
            'artifact-missing'
          );
        }
        throw error;
      }
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = summarizeChunkManifest(parseManifestOrThrow(manifestBytes, artifactPath));
      const location = deriveLocalManifestLocation(manifestPath, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createLocalChunkStore({ baseDir: location.base });
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 's3') {
      if (!options.destinationS3Profile) {
        throw restoreRequestError(
          'Destination S3 profile is missing; cannot download artifact',
          'destination-missing'
        );
      }
      const parsed = parseS3ArtifactPath(artifactPath);
      if (!parsed) {
        throw restoreRequestError(
          `Invalid S3 artifact path: ${artifactPath}`,
          'artifact-missing'
        );
      }
      const profile = s3ProfileFromRow(options.destinationS3Profile);
      if (parsed.bucket !== profile.bucket) {
        throw restoreRequestError(
          `Artifact bucket ${parsed.bucket} does not match profile bucket ${profile.bucket}`,
          'artifact-missing'
        );
      }
      manifestBytes = await readS3ManifestBytes(
        profile,
        parsed.key,
        artifactPath,
        options.signal
      );
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = summarizeChunkManifest(parseManifestOrThrow(manifestBytes, artifactPath));
      const location = deriveS3ManifestLocation(parsed.key, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createIndexCachedChunkStore(
        createS3ChunkStore({ profile, prefix: location.base }),
        {
          configId: options.configId ?? null,
          identity: {
            kind: 's3',
            endpoint: profile.endpoint,
            region: profile.region,
            bucket: profile.bucket,
            prefix: location.base,
          },
        }
      );
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 'server') {
      const server = assertServerDestPullable(options.destinationServer);
      const serverConfig = normalizeServer(server);
      ssh = await connectToServer(serverConfig, { signal: options.signal });
      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      const probeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-manifest-'));
      const probePath = path.join(probeDir, '.manifest.read');
      try {
        try {
          await streamRemoteCommandToFile({
            username: server.username,
            host: server.host,
            port: server.port,
            identityKeyPath: identity.path,
            remoteCommand: `cat ${remotePathShellWord(artifactPath)}`,
            outputPath: probePath,
            signal: options.signal,
            maxBytes: MAX_MANIFEST_BYTES,
          });
        } catch (error) {
          const message = describeError(error);
          if (/No such file|does not exist|not found|Cannot open|cat:/i.test(message)) {
            throw restoreRequestError(
              `Backup artifact not found on dest server: ${artifactPath}`,
              'artifact-missing'
            );
          }
          throw error;
        }
        manifestBytes = await readFileBounded(
          probePath,
          MAX_MANIFEST_BYTES,
          `Chunk manifest ${artifactPath}`
        );
      } finally {
        await fs.rm(probeDir, { recursive: true, force: true }).catch(() => {});
      }
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = summarizeChunkManifest(parseManifestOrThrow(manifestBytes, artifactPath));
      const location = deriveRemoteManifestLocation(artifactPath, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createIndexCachedChunkStore(
        createSshChunkStore({
          session: ssh,
          basePath: location.base,
          commandTarget: {
            username: server.username,
            host: server.host,
            port: server.port,
            identityKeyPath: identity.path,
          },
        }),
        {
          configId: options.configId ?? null,
          identity: {
            kind: 'ssh',
            serverId: server.id,
            host: server.host,
            port: server.port,
            basePath: location.base,
          },
        }
      );
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 'peer') {
      const prepared = await preparePeerDedupStore(options, artifactPath);
      // The peer's packs were fetched into this temp store; it stays until
      // dispose() because every pass reads from it.
      tempDir = prepared.tempDir;
      manifestBytes = prepared.manifestBytes;
      manifest = prepared.manifest;
      manifestRelPath = prepared.manifestRelPath;
      store = prepared.store;
      identities = prepared.identities;
    } else {
      throw restoreRequestError(
        'Restore is only supported when the backup destination is on the LazyBackup host, S3, a bro peer, or an SSH server with key auth',
        'not-restorable'
      );
    }

    // Encrypted manifests always need identities to verify sealed metadata
    // and chunks.
    if (manifest.encryption === 'age') {
      identities = identities ?? (await requireDecryptIdentities());
    }

    // The manifest was read, hash-checked and parsed once above; the plan
    // reuses the verified bytes so it never re-reads them from storage.
    // No expected hash here: a manifest newer than its record may have been accepted.
    const plan = await planChunkedArtifact({
      store,
      manifestRelPath,
      manifestBytes,
      identities,
      neededChunkIndices: options.neededChunkIndices,
      signal: options.signal,
    });
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    const mapError = (error: unknown) => mapMaterializeError(error, artifactPath);
    return {
      archiveName: plan.archiveName,
      manifest: plan.manifest,
      manifestSha256,
      storedBytes: plan.storedBytes,
      rawSize: plan.rawSize,
      encrypted: plan.encrypted,
      emittedBytes: plan.emittedBytes,
      open: (signal?: AbortSignal, openOptions?: { onChunk?: (position: number, rawBytes: Buffer) => void }) => {
        if (disposed) throw new Error('Deduplicated artifact source was disposed');
        return plan.open({ signal, mapError, onChunk: openOptions?.onChunk });
      },
      createRawRangeReader: (rawSizes: RawSizesSource) => plan.createRawRangeReader(rawSizes),
      dispose,
      indexCacheLog: indexCacheLogLine(store),
    };
  } catch (error) {
    await dispose();
    throw mapMaterializeError(error, artifactPath);
  }
}

/**
 * Stage a deduplicated artifact as a plain `.gz` in a fresh temp dir (or, for
 * downloads of encrypted manifests, a re-encrypted `<archive>.age`). Uses the
 * same plan as streaming: open the source, write one pass to the temp file.
 */
export async function materializeDedupArtifact(
  options: MaterializeDedupArtifactOptions
): Promise<{ localPath: string; tempDir: string }> {
  const source = await openDedupArtifactSource(options);
  return stageDedupArtifactSource(source, options);
}

/** Write one pass of an opened source into a new temp dir; disposes the source. */
export async function stageDedupArtifactSource(
  source: DedupArtifactSource,
  options: Pick<MaterializeDedupArtifactOptions, 'artifactPath' | 'decrypt' | 'signal'>
): Promise<{ localPath: string; tempDir: string }> {
  let tempDir: string | null = null;
  try {
    let reencryptRecipients: string[] | undefined;
    if (source.encrypted && options.decrypt === false) {
      reencryptRecipients = await requireEncryptRecipients();
    }
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-'));
    const outputDir = tempDir;
    const plainPath = await writeChunkedArtifactPlan(
      { archiveName: source.archiveName, open: ({ signal } = {}) => source.open(signal) },
      outputDir,
      options.signal
    );
    let localPath = plainPath;
    if (reencryptRecipients) {
      const encryptedFile = await encryptLocalFile(
        plainPath,
        reencryptRecipients,
        `${plainPath}.age`,
        { signal: options.signal }
      );
      localPath = encryptedFile.outPath;
      // Do not leave the plaintext archive beside the .age copy in temp.
      await fs.rm(plainPath, { force: true }).catch(() => {});
    }
    const finalTempDir = outputDir;
    tempDir = null;
    return { localPath, tempDir: finalTempDir };
  } catch (error) {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    throw mapMaterializeError(error, options.artifactPath);
  } finally {
    await source.dispose();
  }
}
