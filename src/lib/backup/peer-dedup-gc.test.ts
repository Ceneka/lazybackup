import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-dedup-gc-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests):
// in a non-isolated `bun test` the shared singleton may already point at
// another file's database or be closed by it.
const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
// Flushing to disk is covered in capped-body.test.ts; here dozens of staged objects
// would only wait for the machine's disk.
const { durable } = await import('@/lib/peer/durable');
const realDurable = { ...durable };
durable.syncFile = async () => {};
durable.syncDir = async () => {};
afterAll(() => {
  Object.assign(durable, realDurable);
});

afterAll(() => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const {
  ageKeys,
  backupConfigs,
  backupHistory,
  peerDeletes,
  peerRecalls,
  peerRunObjects,
  peers,
} = await import('@/lib/db/schema');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const {
  executeBackup,
  restorePathBackup,
} = await import('./index');
const { applyDestinationRetention } = await import('./retention-apply');
import type { BackupConfigWithEndpoints } from './index';
const { generatePeerToken } = await import('@/lib/peer/tokens');
const {
  listStagedObjects,
  peerStagingObjectPath,
  stagedObjectDigest,
  stagedObjectExists,
} = await import('@/lib/peer/staging');
const { POST: ackPost } = await import('@/app/api/peers/agent/ack/route');
const { GET: historyDetailGet } = await import('@/app/api/history/[id]/route');
const { listPeers } = await import('@/lib/peer/pairing');
const { listPendingDeletesForWork } = await import('@/lib/peer/retention');
const {
  PeerRecallPendingError,
  ingestRecallChunk,
} = await import('@/lib/peer/recall');
const {
  PEER_RECALL_CHUNK_MAX_BYTES,
  planRecallChunks,
} = await import('@/lib/peer/recall-chunk');
const {
  peerDedupIndexDir,
  peerDedupManifestsDir,
} = await import('@/lib/peer/dedup-catalog');
const { parseChunkManifest } = await import('@/lib/dedup');

const activeKey = await generateAgeKeyPair();
await db.insert(ageKeys).values({
  id: 'age-key-peer-gc',
  label: 'Peer GC test key',
  identity: activeKey.identity,
  recipient: activeKey.recipient,
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
});

afterAll(async () => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  if (previousAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousAllow;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeIncompressible(seed: number, size: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

async function makeSource(
  name: string,
  options: { seed: number; size?: number; marker?: string }
): Promise<{ sourceDir: string; bigBytes: Buffer }> {
  const sourceDir = path.join(root, name);
  await fs.mkdir(sourceDir, { recursive: true });
  const bigBytes = makeIncompressible(options.seed, options.size ?? 420 * 1024);
  await fs.writeFile(path.join(sourceDir, 'big.bin'), bigBytes);
  await fs.writeFile(path.join(sourceDir, 'small.txt'), options.marker ?? 'version one\n');
  return { sourceDir, bigBytes };
}

async function insertPeer(
  id: string,
  overrides: Partial<typeof peers.$inferInsert> = {}
) {
  const token = generatePeerToken();
  const [row] = await db
    .insert(peers)
    .values({
      id,
      name: `Peer ${id}`,
      remoteBaseUrl: '',
      remotePeerId: 'remote-peer',
      outboundToken: 'outbound-token',
      inboundTokenHash: token.hash,
      inboundTokenPrefix: token.prefix,
      quotaBytes: 256 * 1024 * 1024,
      usedBytes: 0,
      transport: 'mailbox',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return { peer: row!, token: token.token };
}

async function insertConfig(
  config: BackupConfigWithEndpoints & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  }
) {
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: config.sourceKind ?? 'local',
    sourceType: config.sourceType ?? 'path',
    sourcePath: config.sourcePath,
    destinationKind: config.destinationKind ?? 'peer',
    destinationPeerId: config.destinationPeer?.id ?? null,
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    enabled: config.enabled,
    enableEncryption: Boolean(config.enableEncryption),
    enableDedup: Boolean(config.enableDedup),
    deleteExtraneous: Boolean(config.deleteExtraneous),
    enableVersioning: Boolean(config.enableVersioning),
    versionsToKeep: config.versionsToKeep ?? 5,
    enableFileRetention: Boolean(config.enableFileRetention),
  });
}

function peerConfig(
  peer: typeof peers.$inferSelect,
  options: {
    id: string;
    sourcePath: string;
    destinationPath: string;
    versionsToKeep?: number;
    enableVersioning?: boolean;
  }
): BackupConfigWithEndpoints & {
  id: string;
  sourcePath: string;
  destinationPath: string;
} {
  return {
    id: options.id,
    name: 'Peer dedup GC',
    sourceKind: 'local',
    destinationKind: 'peer',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    destinationPeerId: peer.id,
    destinationPeer: peer,
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: true,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: options.enableVersioning ?? true,
    versionsToKeep: options.versionsToKeep ?? 10,
    enableFileRetention: false,
    bandwidthLimitKbps: null,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    sourceGitRepo: null,
  };
}

async function runBackup(
  config: BackupConfigWithEndpoints & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  },
  historyId: string
) {
  const existing = await db.query.backupConfigs.findFirst({
    where: (rows, { eq }) => eq(rows.id, config.id),
  });
  if (!existing) await insertConfig(config);
  await db.insert(backupHistory).values({
    id: historyId,
    configId: config.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
  });
  await executeBackup(config, historyId);
  const row = await db.query.backupHistory.findFirst({
    where: (rows, { eq }) => eq(rows.id, historyId),
  });
  if (!row) throw new Error(`Missing history row ${historyId}`);
  return row;
}

async function ackStagedKey(peerId: string, token: string, key: string) {
  const digest = await stagedObjectDigest(peerId, key);
  if (!digest) throw new Error(`Nothing staged for ${key}`);
  const res = await ackPost(
    new NextRequest('http://127.0.0.1/api/peers/agent/ack', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ key, size: digest.size, sha256: digest.sha256 }),
    })
  );
  expect(res.status).toBe(200);
}

async function ackDeleteKey(peerId: string, token: string, key: string) {
  const res = await ackPost(
    new NextRequest('http://127.0.0.1/api/peers/agent/ack', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ key, exists: false, size: 0 }),
    })
  );
  expect(res.status).toBe(200);
}

async function backdateCatalogIndexes(
  peerId: string,
  base: string,
  ageMs = 2 * 60 * 60 * 1000
): Promise<void> {
  const dir = peerDedupIndexDir(peerId, base);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  const when = new Date(Date.now() - ageMs);
  for (const entry of entries) {
    await fs.utimes(path.join(dir, entry), when, when).catch(() => {});
  }
}

async function countTree(dir: string): Promise<{ files: number; folders: number; total: number }> {
  let files = 0;
  let folders = 0;
  const walk = async (current: string): Promise<void> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        folders += 1;
        await walk(path.join(current, entry.name));
      } else if (entry.isFile()) {
        files += 1;
      }
    }
  };
  await walk(dir);
  return { files, folders, total: files + folders };
}

async function pruneEmptyDirsUnder(rootDir: string): Promise<void> {
  const prune = async (dir: string): Promise<boolean> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    let empty = true;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childEmpty = await prune(path.join(dir, entry.name));
        if (!childEmpty) empty = false;
      } else {
        empty = false;
      }
    }
    if (empty && dir !== rootDir) {
      await fs.rmdir(dir).catch(() => {});
    }
    return empty;
  };
  await prune(rootDir);
}

function receiverFilePath(receiverRoot: string, key: string): string {
  const segments = key.split('/');
  return path.join(receiverRoot, ...segments);
}

async function simulateReceiver(
  peerId: string,
  token: string,
  receiverRoot: string
): Promise<{ pulled: number; deleted: number }> {
  let pulled = 0;
  let deleted = 0;
  const staged = await listStagedObjects(peerId);
  for (const object of staged) {
    const dest = receiverFilePath(receiverRoot, object.key);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(peerStagingObjectPath(peerId, object.key), dest);
    await ackStagedKey(peerId, token, object.key);
    pulled += 1;
  }
  const deletes = await listPendingDeletesForWork(peerId);
  for (const item of deletes) {
    const dest = receiverFilePath(receiverRoot, item.key);
    await fs.unlink(dest).catch(() => {});
    await pruneEmptyDirsUnder(receiverRoot);
    await ackDeleteKey(peerId, token, item.key);
    deleted += 1;
  }
  return { pulled, deleted };
}

function streamOf(bytes: Buffer): ReadableStream<Uint8Array> {
  return Readable.toWeb(Readable.from(bytes)) as ReadableStream<Uint8Array>;
}

/** Friend uploads recalls for a run from the receiver namespace. */
async function fulfillRecallsFromReceiver(options: {
  historyId: string;
  peerId: string;
  token: string;
  quotaBytes: number;
  receiverRoot: string;
}): Promise<number> {
  const rows = await db
    .select()
    .from(peerRecalls)
    .where(eq(peerRecalls.historyId, options.historyId));
  let uploaded = 0;
  for (const row of rows) {
    if (row.status !== 'pending' && row.status !== 'uploading') continue;
    const bytes = await fs
      .readFile(receiverFilePath(options.receiverRoot, row.objectKey))
      .catch(() => null);
    if (!bytes) continue;
    const chunks = planRecallChunks(bytes.length, PEER_RECALL_CHUNK_MAX_BYTES);
    for (let index = 0; index < chunks.length; index += 1) {
      const plan = chunks[index]!;
      const slice = bytes.subarray(plan.start, plan.start + plan.length);
      const result = await ingestRecallChunk({
        recallId: row.id,
        peerId: options.peerId,
        quotaBytes: options.quotaBytes,
        chunkIndex: index,
        chunkCount: chunks.length,
        totalBytes: bytes.length,
        declaredBytes: slice.length,
        body: streamOf(slice),
      });
      if (index === chunks.length - 1) expect(result.done).toBe(true);
    }
    uploaded += 1;
  }
  return uploaded;
}

async function restoreFromReceiver(options: {
  historyId: string;
  peerId: string;
  token: string;
  quotaBytes: number;
  receiverRoot: string;
  targetDir: string;
}): Promise<void> {
  // Ask for the restore; it creates pack recalls (202) when staging is empty.
  try {
    await restorePathBackup(options.historyId, {
      confirm: true,
      targetPath: options.targetDir,
      allowRetarget: true,
    });
  } catch (error) {
    if (!(error instanceof PeerRecallPendingError)) throw error;
  }
  const uploaded = await fulfillRecallsFromReceiver({
    historyId: options.historyId,
    peerId: options.peerId,
    token: options.token,
    quotaBytes: options.quotaBytes,
    receiverRoot: options.receiverRoot,
  });
  if (uploaded > 0) {
    await restorePathBackup(options.historyId, {
      confirm: true,
      targetPath: options.targetDir,
      allowRetarget: true,
    });
  }
}

beforeEach(async () => {
  await db.delete(peerRunObjects);
  await db.delete(peerDeletes);
  await db.delete(peerRecalls);
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(peers);
  await fs.rm(path.join(storageRoot, 'peers-staging'), { recursive: true, force: true });
  await fs.rm(path.join(storageRoot, 'peers-dedup'), { recursive: true, force: true });
  await fs.rm(path.join(storageRoot, 'peers-recall'), { recursive: true, force: true });
});

describe('dedup Bro Space peer chunk GC', () => {
  test('version retention prunes old manifests, tombstones dead packs/indexes, removes staged copies and keeps live packs', async () => {
    const { sourceDir } = await makeSource('gc-dead', { seed: 11 });
    const { peer, token } = await insertPeer('peer_gc_dead');
    const base = 'folders/gc-dead';
    const config = peerConfig(peer, {
      id: 'cfg-gc-dead',
      sourcePath: sourceDir,
      destinationPath: base,
      versionsToKeep: 1,
    });
    const readManifestFor = async (historyId: string, artifactPath: string) => {
      const rel = artifactPath.slice(`peer://${peer.id}/${base}/`.length);
      return parseChunkManifest(
        await fs.readFile(
          path.join(peerDedupManifestsDir(peer.id, base), ...rel.split('/'))
        )
      );
    };
    const history1 = await runBackup(config, 'hist-gc-dead-1');
    expect(history1.status).toBe('success');
    const staged1 = await listStagedObjects(peer.id);
    const oldPacks = staged1
      .filter((o) => o.key.includes('/.lazybackup-chunks/packs/'))
      .map((o) => o.key);
    const oldIndexes = staged1
      .filter((o) => o.key.includes('/.lazybackup-chunks/index/'))
      .map((o) => o.key);
    const oldManifestKey = history1.artifactPath!.slice(`peer://${peer.id}/`.length);
    expect(oldPacks).toHaveLength(1);
    expect(oldIndexes).toHaveLength(oldPacks.length);
    const manifest1 = await readManifestFor(history1.id, history1.artifactPath!);
    await backdateCatalogIndexes(peer.id, base);

    // Completely different data AND a changed root folder mtime so only the
    // shared 1024-zero end-marker chunk is reused from run 1.
    const oldRootTime = new Date(1_600_000_000_000);
    await fs.utimes(sourceDir, oldRootTime, oldRootTime);
    await fs.writeFile(
      path.join(sourceDir, 'big.bin'),
      makeIncompressible(99, 420 * 1024)
    );
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version two\n');
    const history2 = await runBackup(config, 'hist-gc-dead-2');
    expect(history2.status).toBe('success');
    expect(history2.logOutput).not.toContain('Chunk GC:');
    const manifest2 = await readManifestFor(history2.id, history2.artifactPath!);

    // Old run's manifest was pruned by version retention (tombstoned). Run 1's
    // pack stays live because incremental member chunking reuses the shared
    // end-marker chunk; run 2's new file chunks get their own new pack.
    const deletes = await db.select().from(peerDeletes);
    const deleteKeys = deletes.map((row) => row.objectKey).sort();
    expect(deleteKeys).toContain(oldManifestKey);
    expect(deleteKeys).not.toContain(oldPacks[0]!);
    expect(await stagedObjectExists(peer.id, oldPacks[0]!)).toBe(true);
    const indexDir = peerDedupIndexDir(peer.id, base);
    const remainingIndexes = (await fs.readdir(indexDir)).sort();
    expect(remainingIndexes).toEqual(
      manifest2.packs.map((packId) => `${packId}.idx.age`).sort()
    );
    const pack2Id = manifest2.packs.find((id) => !manifest1.packs.includes(id));
    expect(pack2Id).toBeTruthy();

    // Current-run reuse: run 3 reuses big.bin's chunks from run 2's live pack
    // and adds a new pack for the changed small.txt.
    await backdateCatalogIndexes(peer.id, base);
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version three\n');
    const history3 = await runBackup(config, 'hist-gc-dead-3');
    expect(history3.status).toBe('success');
    const manifest3 = await readManifestFor(history3.id, history3.artifactPath!);
    expect(manifest3.packs.some((packId) => manifest2.packs.includes(packId))).toBe(
      true
    );
    expect(manifest3.packs.some((packId) => !manifest2.packs.includes(packId))).toBe(
      true
    );
    const pack3Id = manifest3.packs.find((id) => !manifest2.packs.includes(id))!;
    const deletesAfter3 = await db.select().from(peerDeletes);
    const deleteKeySet = new Set(deletesAfter3.map((row) => row.objectKey));
    for (const packId of manifest3.packs) {
      expect(
        deleteKeySet.has(`${base}/.lazybackup-chunks/packs/${packId}.pack`)
      ).toBe(false);
      expect(
        deleteKeySet.has(`${base}/.lazybackup-chunks/index/${packId}.idx.age`)
      ).toBe(false);
    }

    // Run 4 changes every file and the root mtime: run 2 and run 3 packs become
    // dead and GC tombstones/deletes them (staged copies + catalog indexes).
    await backdateCatalogIndexes(peer.id, base);
    const newRootTime = new Date(1_600_000_010_000);
    await fs.utimes(sourceDir, newRootTime, newRootTime);
    await fs.writeFile(
      path.join(sourceDir, 'big.bin'),
      makeIncompressible(123, 430 * 1024)
    );
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version four\n');
    const history4 = await runBackup(config, 'hist-gc-dead-4');
    expect(history4.status).toBe('success');
    expect(history4.logOutput).toContain('Chunk GC:');
    expect(history4.logOutput).not.toContain('repacked');
    const manifest4 = await readManifestFor(history4.id, history4.artifactPath!);
    expect(manifest4.packs).not.toContain(pack2Id!);
    expect(manifest4.packs).not.toContain(pack3Id);
    const deadPackKeys = [pack2Id!, pack3Id].map(
      (id) => `${base}/.lazybackup-chunks/packs/${id}.pack`
    );
    const deadIndexKeys = [pack2Id!, pack3Id].map(
      (id) => `${base}/.lazybackup-chunks/index/${id}.idx.age`
    );
    const deletesAfter4 = new Set(
      (await db.select().from(peerDeletes)).map((row) => row.objectKey)
    );
    for (const key of [...deadPackKeys, ...deadIndexKeys]) {
      expect(deletesAfter4.has(key)).toBe(true);
    }
    for (const key of deadPackKeys) {
      expect(await stagedObjectExists(peer.id, key)).toBe(false);
    }
    expect((await fs.readdir(indexDir)).sort()).toEqual(
      manifest4.packs.map((packId) => `${packId}.idx.age`).sort()
    );
  }, 30_000);

  test('an open recall blocks GC deletion of the pack and its index until the recall closes', async () => {
    const { sourceDir } = await makeSource('gc-open-recall', { seed: 21 });
    const { peer, token } = await insertPeer('peer_gc_recall');
    const base = 'folders/gc-recall';
    const config = peerConfig(peer, {
      id: 'cfg-gc-recall',
      sourcePath: sourceDir,
      destinationPath: base,
      versionsToKeep: 1,
    });
    const readManifestFor = async (artifactPath: string) => {
      const rel = artifactPath.slice(`peer://${peer.id}/${base}/`.length);
      return parseChunkManifest(
        await fs.readFile(
          path.join(peerDedupManifestsDir(peer.id, base), ...rel.split('/'))
        )
      );
    };
    const history1 = await runBackup(config, 'hist-gc-recall-1');
    const manifest1 = await readManifestFor(history1.artifactPath!);
    await backdateCatalogIndexes(peer.id, base);

    // Run 2 changes every file and the root mtime; its new file chunks land in
    // a new pack (the old pack stays live only for the shared end marker).
    const oldRootTime = new Date(1_600_000_000_000);
    await fs.utimes(sourceDir, oldRootTime, oldRootTime);
    await fs.writeFile(
      path.join(sourceDir, 'big.bin'),
      makeIncompressible(88, 420 * 1024)
    );
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version two\n');
    const history2 = await runBackup(config, 'hist-gc-recall-2');
    expect(history2.status).toBe('success');
    const manifest2 = await readManifestFor(history2.artifactPath!);
    const pack2Id = manifest2.packs.find((id) => !manifest1.packs.includes(id))!;
    expect(pack2Id).toBeTruthy();
    const oldPackKey = `${base}/.lazybackup-chunks/packs/${pack2Id}.pack`;
    const oldIndexKey = `${base}/.lazybackup-chunks/index/${pack2Id}.idx.age`;
    expect(await stagedObjectExists(peer.id, oldPackKey)).toBe(true);
    // Simulate an in-flight restore recall for run 2's pack.
    await db.insert(peerRecalls).values({
      id: 'recall-open-pack',
      peerId: peer.id,
      objectKey: oldPackKey,
      historyId: history2.id,
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    });
    await backdateCatalogIndexes(peer.id, base);

    // Run 3 changes everything again, pruning run 2's manifest; run 2's pack
    // is now dead but its recall is open, so GC must leave pack and index.
    const newRootTime = new Date(1_600_000_010_000);
    await fs.utimes(sourceDir, newRootTime, newRootTime);
    await fs.writeFile(
      path.join(sourceDir, 'big.bin'),
      makeIncompressible(89, 420 * 1024)
    );
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version three\n');
    const history3 = await runBackup(config, 'hist-gc-recall-3');
    expect(history3.status).toBe('success');

    const deletesAfter3 = (await db.select().from(peerDeletes)).map(
      (row) => row.objectKey
    );
    expect(deletesAfter3).not.toContain(oldPackKey);
    expect(deletesAfter3).not.toContain(oldIndexKey);
    expect(await stagedObjectExists(peer.id, oldPackKey)).toBe(true);
    expect(
      await fs
        .stat(path.join(peerDedupIndexDir(peer.id, base), path.posix.basename(oldIndexKey)))
        .then(() => true)
        .catch(() => false)
    ).toBe(true);

    // Close the recall: the next retention pass's GC collects the dead pair.
    await db.delete(peerRecalls).where(eq(peerRecalls.id, 'recall-open-pack'));
    await applyDestinationRetention({
      config: {
        ...config,
        enableDedup: true,
      },
      artifactPath: history3.artifactPath!,
      dedupHistoryUsed: true,
      historyId: history3.id,
    });
    const deletesAfterClose = (await db.select().from(peerDeletes)).map(
      (row) => row.objectKey
    );
    expect(deletesAfterClose).toContain(oldPackKey);
    expect(deletesAfterClose).toContain(oldIndexKey);
    expect(await stagedObjectExists(peer.id, oldPackKey)).toBe(false);
    expect(
      await fs
        .stat(path.join(peerDedupIndexDir(peer.id, base), path.posix.basename(oldIndexKey)))
        .then(() => true)
        .catch(() => false)
    ).toBe(false);
  }, 30_000);
});

describe('dedup Bro Space delivery progress and pending counts', () => {
  test('one dedup run counts as one pending backup and reports per-object deliveryProgress', async () => {
    const { sourceDir } = await makeSource('progress', { seed: 42 });
    const { peer, token } = await insertPeer('peer_progress');
    const config = peerConfig(peer, {
      id: 'cfg-progress',
      sourcePath: sourceDir,
      destinationPath: 'folders/progress',
      enableVersioning: false,
    });
    const history = await runBackup(config, 'hist-progress');
    const staged = await listStagedObjects(peer.id);
    expect(staged.length).toBeGreaterThan(1);

    const listed = (await listPeers()).find((row) => row.id === peer.id)!;
    expect(listed.pendingSyncCount).toBe(1);
    expect(listed.pendingBytes).toBe(
      staged.reduce((sum, object) => sum + object.size, 0)
    );
    expect(listed.oldestPendingAt).toBeTruthy();

    const detail = await historyDetailGet(
      new NextRequest(`http://127.0.0.1/api/history/${history.id}`, {
        method: 'GET',
      }),
      { params: Promise.resolve({ id: history.id }) }
    );
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as {
      deliveryState: string;
      mailboxPending: boolean;
      deliveryProgress: { delivered: number; total: number } | null;
    };
    expect(detailBody.deliveryState).toBe('waiting');
    expect(detailBody.mailboxPending).toBe(true);
    expect(detailBody.deliveryProgress).toEqual({
      delivered: 0,
      total: staged.length,
    });

    // ACK the manifest first: progress moves but the run stays waiting.
    const manifestKey = history.artifactPath!.slice(`peer://${peer.id}/`.length);
    await ackStagedKey(peer.id, token, manifestKey);
    const detail2 = await historyDetailGet(
      new NextRequest(`http://127.0.0.1/api/history/${history.id}`, {
        method: 'GET',
      }),
      { params: Promise.resolve({ id: history.id }) }
    );
    const body2 = (await detail2.json()) as {
      deliveryState: string;
      mailboxPending: boolean;
      deliveryProgress: { delivered: number; total: number } | null;
    };
    expect(body2.mailboxPending).toBe(true);
    expect(body2.deliveryState).toBe('waiting');
    expect(body2.deliveryProgress).toEqual({
      delivered: 1,
      total: staged.length,
    });
    const listed2 = (await listPeers()).find((row) => row.id === peer.id)!;
    expect(listed2.pendingSyncCount).toBe(1);

    const remaining = await listStagedObjects(peer.id);
    expect(remaining.length).toBe(staged.length - 1);
    for (const object of remaining) {
      await ackStagedKey(peer.id, token, object.key);
    }
    const detail3 = await historyDetailGet(
      new NextRequest(`http://127.0.0.1/api/history/${history.id}`, {
        method: 'GET',
      }),
      { params: Promise.resolve({ id: history.id }) }
    );
    const body3 = (await detail3.json()) as {
      deliveryState: string;
      mailboxPending: boolean;
      deliveryProgress: { delivered: number; total: number } | null;
    };
    expect(body3.mailboxPending).toBe(false);
    expect(body3.deliveryState).toBe('stored');
    expect(body3.deliveryProgress).toBeNull();
    const listed3 = (await listPeers()).find((row) => row.id === peer.id)!;
    expect(listed3.pendingSyncCount).toBe(0);
    expect(listed3.pendingBytes).toBe(0);
  }, 30_000);
});

describe('dedup Bro Space 30-run object budget', () => {
  test('30 slowly changing runs with version retention 7 stay under 200 receiver objects and kept runs restore', async () => {
    const { sourceDir } = await makeSource('budget', { seed: 7, size: 180 * 1024 });
    const { peer, token } = await insertPeer('peer_budget');
    const base = 'folders/budget';
    const config = peerConfig(peer, {
      id: 'cfg-budget',
      sourcePath: sourceDir,
      destinationPath: base,
      versionsToKeep: 7,
    });
    const receiverRoot = path.join(root, 'receiver-budget');
    await fs.mkdir(receiverRoot, { recursive: true });
    const historyIds: string[] = [];
    for (let run = 1; run <= 30; run += 1) {
      await fs.writeFile(
        path.join(sourceDir, 'small.txt'),
        `run ${run}\n`
      );
      const history = await runBackup(config, `hist-budget-${run}`);
      expect(history.status).toBe('success');
      historyIds.push(history.id);
      await simulateReceiver(peer.id, token, receiverRoot);
      // Simulate a day passing so the 1 h pack/index GC grace expires.
      await backdateCatalogIndexes(peer.id, base, 2 * 60 * 60 * 1000);
    }

    const counts = await countTree(receiverRoot);
    expect(counts.total).toBeLessThan(200);
    const manifests = await fs
      .readdir(receiverRoot, { recursive: true, withFileTypes: true })
      .then((entries) =>
        entries.filter(
          (entry) => entry.isFile() && entry.name.endsWith('.chunks.json')
        )
      );
    expect(manifests.length).toBe(7);

    const oldestKeptId = historyIds[30 - 7]!;
    const latestId = historyIds[29]!;
    for (const [historyId, expectedMarker] of [
      [oldestKeptId, 'run 24\n'],
      [latestId, 'run 30\n'],
    ] as const) {
      const targetDir = path.join(root, `budget-restore-${historyId}`);
      await restoreFromReceiver({
        historyId,
        peerId: peer.id,
        token,
        quotaBytes: peer.quotaBytes,
        receiverRoot,
        targetDir,
      });
      expect(
        await fs.readFile(path.join(targetDir, 'small.txt'), 'utf8')
      ).toBe(expectedMarker);
      expect((await fs.readdir(targetDir)).sort()).toEqual([
        'big.bin',
        'small.txt',
      ]);
    }
    // Final receiver state still bounded after restores (spools cleaned).
    const spoolEntries = await fs
      .readdir(path.join(storageRoot, 'peers-recall', peer.id), {
        recursive: true,
        withFileTypes: true,
      })
      .catch(() => []);
    expect(
      spoolEntries.filter((entry) => entry.isFile() && entry.name === 'artifact')
    ).toHaveLength(0);
  }, 120_000);
});
