import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { eq } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-dedup-store-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests):
// in a non-isolated `bun test` the shared singleton may already point at
// another file's database or be closed by it.
const realDbExports = { ...(await import('@/lib/db')) };
const realPinned = { ...(await import('@/lib/net/pinned-fetch')) };
const pinnedDeletes: string[] = [];
let onPinnedDelete: ((key: string) => void) | null = null;
mock.module('@/lib/net/pinned-fetch', () => ({
  ...realPinned,
  pinnedFetch: async (
    rawUrl: string,
    _policy: unknown,
    init?: { method?: string }
  ) => {
    const url = new URL(rawUrl);
    if (
      url.pathname === '/api/peers/store' &&
      (init?.method || 'GET').toUpperCase() === 'DELETE'
    ) {
      const key = url.searchParams.get('key') || '';
      pinnedDeletes.push(key);
      onPinnedDelete?.(key);
      return Response.json({ deleted: 1 });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
afterAll(() => {
  mock.module('@/lib/db', () => realDbExports);
  mock.module('@/lib/net/pinned-fetch', () => realPinned);
  dbClient.close();
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const {
  backupConfigs,
  backupHistory,
  peerDeletes,
  peerRecalls,
  peerRunObjects,
  peers,
} = await import('@/lib/db/schema');
const { PeerChunkStore } = await import('./dedup-peer-store');
const { CHUNKER_V1, serializeChunkManifest } = await import('@/lib/dedup');
const { cleanupPeerRunObjectsForHistory, reconcilePeerRunObjectsAtStartup } = await import(
  './dedup-peer-cleanup'
);
const { markInterruptedRunningBackups } = await import('./interrupted-runs');
const {
  catalogBaseHash,
  peerDedupBaseDir,
  peerDedupDir,
  peerDedupIndexDir,
  peerDedupManifestsDir,
} = await import('@/lib/peer/dedup-catalog');
const { generatePeerToken } = await import('@/lib/peer/tokens');
const { listStagedObjects, stagedObjectExists } = await import('@/lib/peer/staging');
const { removePeer } = await import('@/lib/peer/pairing');
const age = await import('age-encryption');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');

afterAll(async () => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function indexBytes(packId: string, packSize: number): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      format: 'lazybackup-chunk-index',
      version: 1,
      pack: packId,
      packSize,
      encryption: 'none',
      chunks: [['ab'.repeat(32), 0, packSize]],
    })
  );
}

/** Manifest of a run whose only chunk is the one `indexBytes` lists. */
function manifestBytesFor(packIds: string[]): Buffer {
  return serializeChunkManifest({
    format: 'lazybackup-chunks',
    version: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    archive: 'app.tar.gz',
    encoding: 'gzip-members',
    encryption: null,
    chunker: { ...CHUNKER_V1 },
    packs: [...packIds].sort(),
    store: '.lazybackup-chunks',
    chunks: packIds.map((_, n) => n.toString(16).padStart(64, '0')),
    rawSize: 1,
    contentSha256: 'ab'.repeat(32),
  });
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
      remotePeerId: 'remote',
      outboundToken: 'outbound-token',
      inboundTokenHash: token.hash,
      inboundTokenPrefix: token.prefix,
      quotaBytes: 64 * 1024 * 1024,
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

async function insertConfig(id: string, peerId: string) {
  await db.insert(backupConfigs).values({
    id,
    name: 'Dedup store test',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/data',
    destinationKind: 'peer',
    destinationPeerId: peerId,
    destinationPath: 'backups/demo',
    schedule: '0 0 * * *',
    enabled: true,
    enableDedup: true,
  });
}

async function insertHistory(
  id: string,
  configId: string,
  artifactPath: string | null = null,
  options: { status?: string; snapshot?: Record<string, unknown> } = {}
) {
  await db.insert(backupHistory).values({
    id,
    configId,
    startTime: new Date(),
    status: options.status ?? 'success',
    artifactPath,
    configSnapshot: JSON.stringify(options.snapshot ?? { enableDedup: true }),
  });
}

async function writePack(name: string, content: Buffer): Promise<{ file: string; packId: string }> {
  const file = path.join(root, name);
  await fs.writeFile(file, content);
  return { file, packId: sha256Hex(content) };
}

async function exists(target: string): Promise<boolean> {
  return fs
    .stat(target)
    .then(() => true)
    .catch(() => false);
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
  pinnedDeletes.length = 0;
  onPinnedDelete = null;
});

describe('PeerChunkStore', () => {
  test('mailbox: stages packs/indexes/manifests, mirrors indexes/manifests and records tracking rows', async () => {
    const { peer } = await insertPeer('p_mail');
    await insertConfig('cfg_mail', peer.id);
    const base = 'backups/demo';
    const manifestRel = '2026-01-01_00-00-00/app.tar.gz.chunks.json';
    const manifestKey = `${base}/${manifestRel}`;
    await insertHistory('h_mail', 'cfg_mail', `peer://${peer.id}/${manifestKey}`, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: base },
    });
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'h_mail',
      configId: 'cfg_mail',
    });

    const packBytes = Buffer.from('pack-content-0001');
    const { file, packId } = await writePack('pack1.bin', packBytes);
    const indexName = `${packId}.idx`;
    const idxBytes = indexBytes(packId, packBytes.length);
    const manifestBytes = manifestBytesFor([packId]);

    await store.putPack(packId, file);
    await store.putIndex(indexName, idxBytes);
    await store.putManifest(manifestRel, manifestBytes);

    const packKey = `${base}/.lazybackup-chunks/packs/${packId}.pack`;
    const indexKey = `${base}/.lazybackup-chunks/index/${indexName}`;
    const staged = await listStagedObjects(peer.id);
    expect(staged.map((o) => o.key).sort()).toEqual(
      [packKey, indexKey, manifestKey].sort()
    );

    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.historyId === 'h_mail' && !row.acked)).toBe(true);
    expect(rows.map((row) => row.objectKey).sort()).toEqual(
      [packKey, indexKey, manifestKey].sort()
    );

    // Catalog copies only for indexes and manifests, with 0700/0600 modes.
    const indexDir = peerDedupIndexDir(peer.id, base);
    const manifestsDir = peerDedupManifestsDir(peer.id, base);
    const catalogIndex = path.join(indexDir, indexName);
    const catalogManifest = path.join(manifestsDir, ...manifestRel.split('/'));
    expect(await fs.readFile(catalogIndex)).toEqual(Buffer.from(idxBytes));
    expect(await fs.readFile(catalogManifest)).toEqual(manifestBytes);
    expect((await fs.stat(indexDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(manifestsDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(catalogIndex)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(catalogManifest)).mode & 0o777).toBe(0o600);
    // No pack data copy in the catalog.
    const catalogFiles = await fs.readdir(peerDedupBaseDir(peer.id, base), {
      recursive: true,
    });
    expect(catalogFiles.some((entry) => String(entry).endsWith('.pack'))).toBe(false);
    expect(catalogBaseHash(base)).toHaveLength(16);

    const indexes = await store.listIndexes();
    expect(indexes.map((info) => info.name)).toEqual([indexName]);
    expect(Buffer.from(await store.readIndex(indexName))).toEqual(Buffer.from(idxBytes));
    const packs = await store.listPacks();
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ name: packId, size: packBytes.length });
    expect(packs[0]!.mtimeMs).toBeGreaterThan(0);
    expect(Buffer.from(await store.readManifest(manifestRel))).toEqual(manifestBytes);
    expect(await store.listManifests()).toEqual([manifestRel]);

    // A non-dedup history row or another config is not listed.
    await db.insert(backupConfigs).values({
      id: 'cfg_other',
      name: 'Other',
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/other',
      destinationKind: 'peer',
      destinationPeerId: peer.id,
      destinationPath: base,
      schedule: '0 0 * * *',
      enabled: true,
    });
    await insertHistory(
      'h_other_dedup',
      'cfg_other',
      `peer://${peer.id}/${base}/2026-01-02_00-00-00/other.tar.gz.chunks.json`,
      { snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: base } }
    );
    expect(await store.listManifests()).toEqual([manifestRel]);

    const [firstByte] = await store.readPackRanges(packId, [
      { offset: 0, length: 1 },
    ]);
    expect(Buffer.from(firstByte!)).toEqual(packBytes.subarray(0, 1));
    await expect(store.readIndex('f'.repeat(64) + '.idx')).rejects.toThrow(/missing/i);
    await expect(store.readManifest('missing.chunks.json')).rejects.toThrow(/not found/i);

    // Stale catalog temp files are swept; fresh ones survive.
    const oldTemp = path.join(indexDir, '.tmp-old');
    const freshTemp = path.join(indexDir, '.tmp-fresh');
    await fs.writeFile(oldTemp, 'old');
    await fs.writeFile(freshTemp, 'fresh');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(oldTemp, old, old);
    expect(await store.sweepTemp(1000)).toBe(1);
    expect(await exists(oldTemp)).toBe(false);
    expect(await exists(freshTemp)).toBe(true);
  });

  test('listPacks decrypts encrypted catalog indexes with caller identities', async () => {
    const { peer } = await insertPeer('p_enc');
    await insertConfig('cfg_enc', peer.id);
    await insertHistory('h_enc', 'cfg_enc', null, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: 'backups/enc' },
    });
    const packBytes = Buffer.from('encrypted-index-pack');
    const packId = sha256Hex(packBytes);
    const keyPair = await generateAgeKeyPair();
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(keyPair.recipient);
    const encryptedIndex = await encrypter.encrypt(
      new TextEncoder().encode(
        JSON.stringify({
          format: 'lazybackup-chunk-index',
          version: 1,
          pack: packId,
          packSize: packBytes.length,
          encryption: 'age',
          chunks: [['ab'.repeat(32), 0, packBytes.length]],
        })
      )
    );
    const withoutIds = new PeerChunkStore({
      peer,
      base: 'backups/enc',
      historyId: 'h_enc',
      configId: 'cfg_enc',
    });
    await withoutIds.putIndex(`${packId}.idx.age`, encryptedIndex);
    expect(await withoutIds.listPacks()).toEqual([]);

    const store = new PeerChunkStore({
      peer,
      base: 'backups/enc',
      historyId: 'h_enc',
      configId: 'cfg_enc',
      identities: [keyPair.identity],
    });
    const packs = await store.listPacks();
    expect(packs).toHaveLength(1);
    expect(packs[0]).toMatchObject({ name: packId, size: packBytes.length });
    expect(Buffer.from(await store.readIndex(`${packId}.idx.age`))).toEqual(
      Buffer.from(encryptedIndex)
    );
  });

  test('listManifests fails closed on an unreadable or unclassifiable history snapshot', async () => {
    const { peer } = await insertPeer('p_gc_failclosed');
    await insertConfig('cfg_gc_failclosed', peer.id);
    const base = 'backups/gc';
    const manifestKey = `${base}/app.tar.gz.chunks.json`;
    await db.insert(backupHistory).values({
      id: 'h_corrupt_snapshot',
      configId: 'cfg_gc_failclosed',
      startTime: new Date(),
      status: 'success',
      artifactPath: `peer://${peer.id}/${manifestKey}`,
      configSnapshot: '{not-json',
    });
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'h_corrupt_snapshot',
      configId: 'cfg_gc_failclosed',
    });
    await expect(store.listManifests()).rejects.toThrow(/Cannot read config snapshot/);

    await db
      .update(backupHistory)
      .set({ configSnapshot: null })
      .where(eq(backupHistory.id, 'h_corrupt_snapshot'));
    await expect(store.listManifests()).rejects.toThrow(/Cannot classify/);
  });

  test('direct: uploads through the injected client seam and tracks acked rows', async () => {
    const { peer } = await insertPeer('p_direct', { transport: 'direct' });
    await insertConfig('cfg_direct', peer.id);
    await insertHistory('h_direct', 'cfg_direct', null, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: 'backups/direct' },
    });
    const uploaded: Array<{
      key: string;
      bytes: Buffer;
      sha256Hex?: string | null;
      bandwidthLimitKbps?: number | null;
    }> = [];
    const deleted: string[] = [];
    const store = new PeerChunkStore({
      peer,
      base: 'backups/direct',
      historyId: 'h_direct',
      configId: 'cfg_direct',
      bandwidthLimitKbps: 512,
      client: {
        uploadPeerObject: async (targetPeer, objectKey, localFilePath, options) => {
          expect(targetPeer.id).toBe(peer.id);
          const bytes = await fs.readFile(localFilePath);
          const sha = sha256Hex(bytes);
          uploaded.push({
            key: objectKey,
            bytes,
            sha256Hex: options?.sha256Hex,
            bandwidthLimitKbps: options?.bandwidthLimitKbps,
          });
          return {
            size: bytes.length,
            sha256: sha,
            checksumVerified: options?.sha256Hex === sha,
          };
        },
        deletePeerObject: async (_targetPeer, objectKey) => {
          deleted.push(objectKey);
        },
      },
    });

    const packBytes = Buffer.from('direct-pack');
    const { file, packId } = await writePack('direct-pack.bin', packBytes);
    const indexName = `${packId}.idx`;
    const idxBytes = indexBytes(packId, packBytes.length);
    const manifestRel = 'app.tar.gz.chunks.json';
    const manifestBytes = manifestBytesFor([packId]);

    await store.putPack(packId, file);
    await store.putIndex(indexName, idxBytes);
    await store.putManifest(manifestRel, manifestBytes);

    expect(uploaded.map((u) => u.key)).toEqual([
      `backups/direct/.lazybackup-chunks/packs/${packId}.pack`,
      `backups/direct/.lazybackup-chunks/index/${indexName}`,
      `backups/direct/app.tar.gz.chunks.json`,
    ]);
    expect(uploaded[0]!.sha256Hex).toBe(packId);
    expect(uploaded[0]!.bytes).toEqual(packBytes);
    expect(uploaded[1]!.sha256Hex).toBe(sha256Hex(idxBytes));
    expect(uploaded[2]!.sha256Hex).toBe(sha256Hex(manifestBytes));
    expect(uploaded.every((u) => u.bandwidthLimitKbps === 512)).toBe(true);

    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.acked)).toBe(true);
    expect(await listStagedObjects(peer.id)).toEqual([]);
    expect(await exists(path.join(peerDedupIndexDir(peer.id, 'backups/direct'), indexName))).toBe(
      true
    );
    expect(await store.listPacks()).toHaveLength(1);

    await store.deleteIndexes([indexName]);
    expect(deleted).toContain(`backups/direct/.lazybackup-chunks/index/${indexName}`);
    expect(await exists(path.join(peerDedupIndexDir(peer.id, 'backups/direct'), indexName))).toBe(
      false
    );
    await store.deletePacks([packId]);
    expect(deleted).toContain(`backups/direct/.lazybackup-chunks/packs/${packId}.pack`);

    // Open recalls block deletion (direct transport) and keep the object.
    const blockedPack = Buffer.from('blocked-pack');
    const blocked = await writePack('blocked-pack.bin', blockedPack);
    await db.insert(peerRecalls).values({
      id: 'recall-direct',
      peerId: peer.id,
      objectKey: `backups/direct/.lazybackup-chunks/packs/${blocked.packId}.pack`,
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    });
    deleted.length = 0;
    await store.deletePacks([blocked.packId]);
    expect(deleted).toEqual([]);
  });

  test('mailbox deletes: tombstones keys, drops catalog copies, skips open recalls', async () => {
    const { peer } = await insertPeer('p_del');
    await insertConfig('cfg_del', peer.id);
    await insertHistory('h_del', 'cfg_del', null, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: 'backups/del' },
    });
    const store = new PeerChunkStore({
      peer,
      base: 'backups/del',
      historyId: 'h_del',
      configId: 'cfg_del',
    });
    const packBytes = Buffer.from('delete-me-pack');
    const { file, packId } = await writePack('delete-pack.bin', packBytes);
    const indexName = `${packId}.idx`;
    await store.putPack(packId, file);
    await store.putIndex(indexName, indexBytes(packId, packBytes.length));

    const indexKey = `backups/del/.lazybackup-chunks/index/${indexName}`;
    const packKey = `backups/del/.lazybackup-chunks/packs/${packId}.pack`;
    await db.insert(peerRecalls).values({
      id: 'recall-open',
      peerId: peer.id,
      objectKey: indexKey,
      status: 'pending',
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: new Date(),
    });

    await store.deleteIndexes([indexName]);
    expect(await db.select().from(peerDeletes)).toHaveLength(0);
    expect(await stagedObjectExists(peer.id, indexKey)).toBe(true);
    expect(await exists(path.join(peerDedupIndexDir(peer.id, 'backups/del'), indexName))).toBe(
      true
    );

    // Close the recall; the next delete tombstones the key and drops the mirror.
    await db.delete(peerRecalls);
    await store.deleteIndexes([indexName]);
    const deletes = await db.select().from(peerDeletes);
    expect(deletes.map((row) => row.objectKey)).toEqual([indexKey]);
    expect(deletes[0]!.status).toBe('pending');
    expect(await stagedObjectExists(peer.id, indexKey)).toBe(false);
    expect(await exists(path.join(peerDedupIndexDir(peer.id, 'backups/del'), indexName))).toBe(
      false
    );

    await store.deletePacks([packId]);
    const allDeletes = await db.select().from(peerDeletes);
    expect(allDeletes.map((row) => row.objectKey).sort()).toEqual(
      [indexKey, packKey].sort()
    );
    expect(await stagedObjectExists(peer.id, packKey)).toBe(false);
  });

  test('mailbox: a fast ACK during staging is not overwritten back to unacked', async () => {
    const { peer } = await insertPeer('p_ack_race');
    await insertConfig('cfg_ack_race', peer.id);
    await insertHistory('h_ack_race', 'cfg_ack_race', null, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: 'backups/ack' },
    });
    const store = new PeerChunkStore({
      peer,
      base: 'backups/ack',
      historyId: 'h_ack_race',
      configId: 'cfg_ack_race',
    });
    const internal = store as unknown as {
      stageLocalFile(
        objectKey: string,
        localFilePath: string,
        signal?: AbortSignal
      ): Promise<void>;
    };
    const realStage = internal.stageLocalFile.bind(store);
    internal.stageLocalFile = async (objectKey, localFilePath, signal) => {
      await realStage(objectKey, localFilePath, signal);
      // The host pulls and ACKs the staged object before putPack returns.
      await db
        .update(peerRunObjects)
        .set({ acked: true })
        .where(eq(peerRunObjects.objectKey, objectKey));
    };
    const packBytes = Buffer.from('ack-race-pack');
    const { file, packId } = await writePack('ack-race.bin', packBytes);
    await store.putPack(packId, file);

    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.acked).toBe(true);
  });

  test('crash between recording a put and staging is cleaned after a restart', async () => {
    const { peer } = await insertPeer('p_crash_reg');
    await insertConfig('cfg_crash_reg', peer.id);
    const base = 'backups/crash-reg';
    await insertHistory('h_crash_reg', 'cfg_crash_reg', null, {
      status: 'running',
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: base },
    });
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'h_crash_reg',
      configId: 'cfg_crash_reg',
    });
    const packId = 'ab'.repeat(32);
    const missing = path.join(root, 'missing-pack.bin');
    await expect(store.putPack(packId, missing)).rejects.toThrow();

    const packKey = `${base}/.lazybackup-chunks/packs/${packId}.pack`;
    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      historyId: 'h_crash_reg',
      objectKey: packKey,
      acked: false,
    });
    expect(await listStagedObjects(peer.id)).toEqual([]);

    // Process crash: startup fails the running run, then reconciles its rows.
    expect(await markInterruptedRunningBackups()).toBe(1);
    const summary = await reconcilePeerRunObjectsAtStartup();
    expect(summary.failedRunsCleaned).toBe(1);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await listStagedObjects(peer.id)).toEqual([]);
  });

  test('crash after staging but before the run finishes is cleaned at startup', async () => {
    const { peer } = await insertPeer('p_crash_stage');
    await insertConfig('cfg_crash_stage', peer.id);
    const base = 'backups/crash-stage';
    const manifestRel = '2026-03-01_00-00-00/app.tar.gz.chunks.json';
    await insertHistory('h_crash_stage', 'cfg_crash_stage', null, {
      status: 'running',
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: base },
    });
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'h_crash_stage',
      configId: 'cfg_crash_stage',
    });
    const packBytes = Buffer.from('crash-staged-pack');
    const { file, packId } = await writePack('crash-staged.bin', packBytes);
    const indexName = `${packId}.idx`;
    await store.putPack(packId, file);
    await store.putIndex(indexName, indexBytes(packId, packBytes.length));
    await store.putManifest(manifestRel, manifestBytesFor([packId]));

    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => !row.acked)).toBe(true);
    expect(await listStagedObjects(peer.id)).toHaveLength(3);
    expect(
      await exists(path.join(peerDedupIndexDir(peer.id, base), indexName))
    ).toBe(true);

    expect(await markInterruptedRunningBackups()).toBe(1);
    const summary = await reconcilePeerRunObjectsAtStartup();
    expect(summary.failedRunsCleaned).toBe(1);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await listStagedObjects(peer.id)).toEqual([]);
    expect(
      await fs.readdir(peerDedupBaseDir(peer.id, base)).catch(() => [])
    ).toEqual([]);
  });

  test('failed direct upload is deleted remotely along with its tracking row', async () => {
    const { peer } = await insertPeer('p_direct_fail', {
      transport: 'direct',
      remoteBaseUrl: 'http://host.test:3000',
    });
    await insertConfig('cfg_direct_fail', peer.id);
    const base = 'backups/direct-fail';
    await insertHistory('h_direct_fail', 'cfg_direct_fail', null, {
      status: 'failed',
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: base },
    });
    const remote = new Map<string, Buffer>();
    onPinnedDelete = (key) => {
      remote.delete(key);
    };
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'h_direct_fail',
      configId: 'cfg_direct_fail',
      client: {
        uploadPeerObject: async (_peer, objectKey, localFilePath) => {
          // Bytes reach the peer, then the response is lost (crash/failure).
          remote.set(objectKey, await fs.readFile(localFilePath));
          throw new Error('connection reset after upload');
        },
      },
    });
    const packBytes = Buffer.from('direct-fail-pack');
    const { file, packId } = await writePack('direct-fail.bin', packBytes);
    const packKey = `${base}/.lazybackup-chunks/packs/${packId}.pack`;
    await expect(store.putPack(packId, file)).rejects.toThrow(/connection reset/);

    expect(remote.has(packKey)).toBe(true);
    const rows = await db.select().from(peerRunObjects);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.acked).toBe(false);

    const result = await cleanupPeerRunObjectsForHistory('h_direct_fail');
    expect(result.deletedRemote).toBe(1);
    expect(pinnedDeletes).toContain(packKey);
    expect(remote.has(packKey)).toBe(false);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
  });

  test('removing a peer deletes its dedup catalog directory and tracking rows', async () => {
    const { peer } = await insertPeer('p_remove');
    await insertConfig('cfg_remove', peer.id);
    await insertHistory('h_remove', 'cfg_remove', null, {
      snapshot: { enableDedup: true, destinationKind: 'peer', destinationPath: 'backups/remove' },
    });
    const store = new PeerChunkStore({
      peer,
      base: 'backups/remove',
      historyId: 'h_remove',
      configId: 'cfg_remove',
    });
    const packBytes = Buffer.from('remove-pack');
    const { file, packId } = await writePack('remove-pack.bin', packBytes);
    await store.putPack(packId, file);
    await store.putIndex(`${packId}.idx`, indexBytes(packId, packBytes.length));
    expect(await exists(peerDedupDir(peer.id))).toBe(true);

    const removed = await removePeer(peer.id, { deleteNow: true });
    expect(removed?.removed).toBe(true);
    expect(await exists(peerDedupDir(peer.id))).toBe(false);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
  });
});
