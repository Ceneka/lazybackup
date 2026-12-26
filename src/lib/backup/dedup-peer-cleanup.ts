/**
 * Cleanup for failed/cancelled/interrupted deduplicated Bro Space runs.
 *
 * A failed run's objects are unreferenced unless another history row still
 * tracks the same key (content-addressed packs can repeat across runs) or
 * another run's catalog manifest references the pack. Staged copies are
 * removed, already-delivered objects are deleted/tombstoned, catalog copies of
 * this run's indexes/manifests are dropped, and its tracking rows are removed.
 */
import { and, eq, ne } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory, peers, peerRunObjects } from '@/lib/db/schema';
import {
  isSafeIndexName,
  parseChunkManifest,
  assertSafeManifestRelPath,
} from '@/lib/dedup';
import { deletePeerObjectKeys } from './dedup-peer-store';
import {
  deleteCatalogIndex,
  deleteCatalogManifest,
  findCatalogManifestForObjectKey,
  listCatalogManifests,
  pruneEmptyCatalogDirs,
  readCatalogManifest,
} from '@/lib/peer/dedup-catalog';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import {
  deletePeerRunObjectsForHistory,
  getPeerRunObjectStats,
  hasOtherPeerRunObjectReference,
} from '@/lib/peer/run-objects';
import { deleteStagedObject } from '@/lib/peer/staging';
import { normalizeS3Prefix } from './destination';
import { parseRestoreSnapshot } from './restore-snapshot';
import { deliverFullyAckedDedupRun } from './history';

type PeerRow = typeof peers.$inferSelect;

type TrackedKeyInfo =
  | { kind: 'pack'; base: string; packId: string }
  | { kind: 'index'; base: string; name: string }
  | {
      kind: 'manifest';
      base: string | null;
      relPath: string | null;
      baseDir?: string;
    }
  | { kind: 'other' };

const PACK_REST_RE = /^packs\/([0-9a-f]{64})\.pack$/;

function parseChunkKey(objectKey: string): { base: string; rest: string } | null {
  const marker = '.lazybackup-chunks/';
  if (objectKey.startsWith(marker)) {
    return { base: '', rest: objectKey.slice(marker.length) };
  }
  const idx = objectKey.indexOf(`/${marker}`);
  if (idx >= 0) {
    return { base: objectKey.slice(0, idx), rest: objectKey.slice(idx + 1 + marker.length) };
  }
  return null;
}

function manifestRelForBase(objectKey: string, base: string): string | null {
  const prefix = base ? `${base}/` : '';
  if (!objectKey.startsWith(prefix)) return null;
  const relPath = objectKey.slice(prefix.length);
  if (!relPath || relPath.split('/').length > 2) return null;
  try {
    assertSafeManifestRelPath(relPath);
    return relPath;
  } catch {
    return null;
  }
}

async function classifyObjectKey(
  objectKey: string,
  snapshotBase: string | null
): Promise<TrackedKeyInfo> {
  const chunkKey = parseChunkKey(objectKey);
  if (chunkKey) {
    const packMatch = PACK_REST_RE.exec(chunkKey.rest);
    if (packMatch?.[1]) {
      return { kind: 'pack', base: chunkKey.base, packId: packMatch[1] };
    }
    if (chunkKey.rest.startsWith('index/')) {
      const name = chunkKey.rest.slice('index/'.length);
      if (isSafeIndexName(name)) {
        return { kind: 'index', base: chunkKey.base, name };
      }
    }
    return { kind: 'other' };
  }
  if (snapshotBase != null) {
    const relPath = manifestRelForBase(objectKey, snapshotBase);
    if (relPath) {
      return { kind: 'manifest', base: snapshotBase, relPath };
    }
  }
  // Manifest key without a usable snapshot/config base: resolve the catalog
  // copy later by verifying the base hash stored in the catalog directory name.
  return { kind: 'manifest', base: null, relPath: null };
}

async function manifestCatalogLocation(
  peerId: string,
  objectKey: string,
  info: Extract<TrackedKeyInfo, { kind: 'manifest' }>
): Promise<{ base: string; relPath: string } | null> {
  if (info.base != null && info.relPath) {
    return { base: info.base, relPath: info.relPath };
  }
  const found = await findCatalogManifestForObjectKey(peerId, objectKey);
  if (!found) return null;
  return { base: found.base, relPath: found.relPath };
}

async function packReferencedByCatalogManifests(options: {
  peerId: string;
  base: string;
  packId: string;
  excludedRelPaths: Set<string>;
}): Promise<boolean> {
  let rels: string[];
  try {
    rels = await listCatalogManifests(options.peerId, options.base);
  } catch {
    return true; // Cannot tell: keep the pack, chunk GC decides later.
  }
  for (const relPath of rels) {
    if (options.excludedRelPaths.has(relPath)) continue;
    try {
      const bytes = await readCatalogManifest(options.peerId, options.base, relPath);
      const manifest = parseChunkManifest(bytes);
      if (manifest.packs.includes(options.packId)) return true;
    } catch {
      return true; // An unreadable manifest may need this pack.
    }
  }
  return false;
}

export type CleanupPeerRunResult = {
  processedRows: number;
  deletedStaged: number;
  deletedRemote: number;
  droppedCatalog: number;
};

/**
 * Remove every tracked object and catalog copy of one run and delete its
 * tracking rows. Best effort: individual failures are logged, rows are always
 * removed so a failed run does not linger.
 */
export async function cleanupPeerRunObjectsForHistory(
  historyId: string
): Promise<CleanupPeerRunResult> {
  const result: CleanupPeerRunResult = {
    processedRows: 0,
    deletedStaged: 0,
    deletedRemote: 0,
    droppedCatalog: 0,
  };
  const rows = await db
    .select()
    .from(peerRunObjects)
    .where(eq(peerRunObjects.historyId, historyId));
  if (rows.length === 0) return result;

  const historyRow = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    columns: { configSnapshot: true, artifactPath: true },
  });
  let snapshotBase: string | null = null;
  if (historyRow?.configSnapshot) {
    const snapshot = parseRestoreSnapshot(historyRow.configSnapshot);
    if (snapshot) snapshotBase = normalizeS3Prefix(snapshot.destinationPath);
  }

  // Pre-classify rows so the run's own manifest rel paths can be excluded from
  // the "another run's catalog manifest references this pack" check.
  const infos = new Map<string, TrackedKeyInfo>();
  for (const row of rows) {
    const key = `${row.peerId}\u0000${row.objectKey}`;
    if (!infos.has(key)) {
      infos.set(key, await classifyObjectKey(row.objectKey, snapshotBase));
    }
  }
  const ownManifestsByBase = new Map<string, Set<string>>();
  const addOwnManifest = (peerId: string, base: string, relPath: string) => {
    const mapKey = `${peerId}\u0000${base}`;
    let set = ownManifestsByBase.get(mapKey);
    if (!set) {
      set = new Set();
      ownManifestsByBase.set(mapKey, set);
    }
    set.add(relPath);
  };
  for (const [key, info] of infos) {
    const peerId = key.slice(0, key.indexOf('\u0000'));
    if (info.kind === 'manifest') {
      if (info.base != null && info.relPath) {
        addOwnManifest(peerId, info.base, info.relPath);
      } else {
        const found = await manifestCatalogLocation(
          peerId,
          key.slice(key.indexOf('\u0000') + 1),
          info
        );
        if (found) addOwnManifest(peerId, found.base, found.relPath);
      }
    }
  }
  if (historyRow?.artifactPath) {
    const ref = parsePeerArtifactPath(historyRow.artifactPath);
    if (ref && snapshotBase != null) {
      const relPath = manifestRelForBase(ref.objectKey, snapshotBase);
      if (relPath) addOwnManifest(ref.peerId, snapshotBase, relPath);
    }
  }

  const peersById = new Map<string, PeerRow | null>();
  const openRecallByPeer = new Map<string, Set<string>>();
  const { listObjectKeysWithOpenRecalls } = await import('@/lib/peer/recall');

  try {
    for (const row of rows) {
      result.processedRows += 1;
      const infoKey = `${row.peerId}\u0000${row.objectKey}`;
      const info = infos.get(infoKey) ?? ({ kind: 'other' } as const);
      if (!peersById.has(row.peerId)) {
        peersById.set(
          row.peerId,
          (await db.query.peers.findFirst({ where: eq(peers.id, row.peerId) })) ?? null
        );
      }
      const peer = peersById.get(row.peerId) ?? null;
      if (!openRecallByPeer.has(row.peerId)) {
        openRecallByPeer.set(
          row.peerId,
          await listObjectKeysWithOpenRecalls(row.peerId).catch(() => new Set<string>())
        );
      }
      const openRecalls = openRecallByPeer.get(row.peerId)!;
      if (openRecalls.has(row.objectKey)) {
        // A restore recall still needs this key; leave staged/remote/catalog
        // copies alone but drop the tracking row.
        continue;
      }

      let referenced = await hasOtherPeerRunObjectReference({
        historyId,
        peerId: row.peerId,
        objectKey: row.objectKey,
      }).catch(() => true);

      if (!referenced && (info.kind === 'pack' || info.kind === 'index')) {
        const own = ownManifestsByBase.get(`${row.peerId}\u0000${info.base}`) ?? new Set();
        const packId =
          info.kind === 'pack'
            ? info.packId
            : info.name.replace(/\.idx(?:\.age)?$/, '');
        const storePrefix = `${info.base ? `${info.base}/` : ''}.lazybackup-chunks`;
        // A later run may track the same content-addressed pack (or its index)
        // even if this row's exact key is different.
        for (const relatedKey of [
          `${storePrefix}/packs/${packId}.pack`,
          `${storePrefix}/index/${packId}.idx`,
          `${storePrefix}/index/${packId}.idx.age`,
        ]) {
          if (
            await hasOtherPeerRunObjectReference({
              historyId,
              peerId: row.peerId,
              objectKey: relatedKey,
            }).catch(() => true)
          ) {
            referenced = true;
            break;
          }
        }
        if (!referenced) {
          referenced = await packReferencedByCatalogManifests({
            peerId: row.peerId,
            base: info.base,
            packId,
            excludedRelPaths: own,
          });
        }
      }
      if (!referenced && info.kind === 'manifest') {
        const artifactPath = `peer://${row.peerId}/${row.objectKey}`;
        const other = await db.query.backupHistory.findFirst({
          where: and(
            eq(backupHistory.artifactPath, artifactPath),
            eq(backupHistory.status, 'success'),
            eq(backupHistory.artifactRemoved, false),
            ne(backupHistory.id, historyId)
          ),
          columns: { id: true },
        });
        referenced = Boolean(other);
      }

      if (!referenced) {
        // Staged copy (no-op for direct/already-acked).
        try {
          await deleteStagedObject(row.peerId, row.objectKey);
          result.deletedStaged += 1;
        } catch (error) {
          console.warn(
            `[peer-dedup-cleanup] staged delete failed for ${row.objectKey}:`,
            error instanceof Error ? error.message : error
          );
        }

        // Direct uploads have a tracking row before the remote object is
        // stored, so an unacked row may still have reached the peer (crash or
        // failed response after the bytes landed). Delete it there too; 404 is
        // treated as already gone by the client.
        if (row.acked || peer?.transport === 'direct') {
          const outcome = await deletePeerObjectKeys({
            peer,
            keys: [row.objectKey],
          }).catch((error) => ({
            deletedKeys: [],
            skippedRecallKeys: [],
            failed: [{ key: row.objectKey, error: error instanceof Error ? error.message : String(error) }],
          }));
          if (outcome.deletedKeys.length > 0) result.deletedRemote += 1;
          for (const failure of outcome.failed) {
            console.warn(
              `[peer-dedup-cleanup] peer delete failed for ${failure.key}: ${failure.error}`
            );
          }
          if (outcome.skippedRecallKeys.length > 0) {
            // Recall opened after the snapshot: keep catalog copy and row? Row
            // is removed below; object remains on the peer.
            continue;
          }
        }

        // Drop catalog copies for indexes/manifests (never packs).
        if (info.kind === 'index') {
          try {
            await deleteCatalogIndex(row.peerId, info.base, info.name);
            result.droppedCatalog += 1;
          } catch (error) {
            console.warn(
              `[peer-dedup-cleanup] catalog index delete failed for ${info.name}:`,
              error instanceof Error ? error.message : error
            );
          }
        } else if (info.kind === 'manifest') {
          const location = await manifestCatalogLocation(row.peerId, row.objectKey, info);
          if (location) {
            try {
              await deleteCatalogManifest(
                row.peerId,
                location.base,
                location.relPath
              );
              result.droppedCatalog += 1;
            } catch (error) {
              console.warn(
                `[peer-dedup-cleanup] catalog manifest delete failed for ${location.relPath}:`,
                error instanceof Error ? error.message : error
              );
            }
          }
        }
      }
    }
  } finally {
    await deletePeerRunObjectsForHistory(historyId).catch((error) => {
      console.warn(
        `[peer-dedup-cleanup] failed to drop tracking rows for ${historyId}:`,
        error instanceof Error ? error.message : error
      );
    });
    for (const mapKey of ownManifestsByBase.keys()) {
      const [peerId, base] = mapKey.split('\u0000');
      if (peerId && base != null) {
        await pruneEmptyCatalogDirs(peerId, base).catch(() => {});
      }
    }
    for (const [peerId, info] of infos) {
      if (info.kind !== 'index' && info.kind !== 'pack') continue;
      const pid = peerId.slice(0, peerId.indexOf('\u0000'));
      if (pid) await pruneEmptyCatalogDirs(pid, info.base).catch(() => {});
    }
  }

  return result;
}

/**
 * Startup sweep: clean runs whose history row failed or is gone, and housekeep
 * successful runs whose tracked objects are all acked (deliver + drop rows).
 * Runs after `markInterruptedRunningBackups` so interrupted runs are failed.
 */
export async function reconcilePeerRunObjectsAtStartup(): Promise<{
  failedRunsCleaned: number;
  deliveredRuns: number;
}> {
  const tracked = await db
    .selectDistinct({ historyId: peerRunObjects.historyId })
    .from(peerRunObjects);
  let failedRunsCleaned = 0;
  let deliveredRuns = 0;
  for (const { historyId } of tracked) {
    const row = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, historyId),
      columns: { status: true },
    });
    if (!row || row.status === 'failed') {
      await cleanupPeerRunObjectsForHistory(historyId).catch((error) => {
        console.warn(
          `[peer-dedup-cleanup] startup cleanup failed for ${historyId}:`,
          error instanceof Error ? error.message : error
        );
      });
      failedRunsCleaned += 1;
      continue;
    }
    if (row.status !== 'success') continue;
    const stats = await getPeerRunObjectStats(historyId);
    if (stats.total > 0 && stats.unacked === 0) {
      await deliverFullyAckedDedupRun(historyId).catch((error) => {
        console.warn(
          `[peer-dedup-cleanup] startup delivery housekeeping failed for ${historyId}:`,
          error instanceof Error ? error.message : error
        );
      });
      deliveredRuns += 1;
    }
  }
  return { failedRunsCleaned, deliveredRuns };
}
