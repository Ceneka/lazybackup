import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { NextRequest } from 'next/server';
import { eq, sql } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-peer-dedup-wiring-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

const realPinned = { ...(await import('@/lib/net/pinned-fetch')) }; // copy: Bun patches the live namespace when mocked
const realSuccessPing = { ...(await import('@/lib/notify/success-ping')) }; // copy: Bun patches the live namespace when mocked

const pings: Array<{ historyId: string; configId?: string }> = [];
const remoteUploads = new Map<string, Buffer>();
const remoteDeletes: string[] = [];
let pinnedError: string | null = null;

async function readBody(body: unknown): Promise<Buffer> {
  if (body == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body === 'object' && body !== null && Symbol.asyncIterator in body) {
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<unknown>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported fake request body');
}

mock.module('@/lib/notify/success-ping', () => ({
  ...realSuccessPing,
  notifyBackupSuccess: async (input: { historyId: string; configId?: string }) => {
    pings.push({ historyId: input.historyId, configId: input.configId });
  },
}));

mock.module('@/lib/net/pinned-fetch', () => ({
  ...realPinned,
  pinnedFetch: async (rawUrl: string, _policy: unknown, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    if (pinnedError) throw new Error(pinnedError);
    const url = new URL(rawUrl);
    const method = init?.method || 'GET';
    if (url.pathname === '/api/peers/store' && method === 'PUT') {
      const key = url.searchParams.get('key');
      if (!key) return Response.json({ error: 'missing key' }, { status: 400 });
      const bytes = await readBody(init?.body);
      const sha = createHash('sha256').update(bytes).digest('hex');
      const expected = init?.headers?.['X-Lazybro-Sha256'];
      if (expected && expected.toLowerCase() !== sha) {
        return Response.json({ error: 'checksum mismatch' }, { status: 422 });
      }
      remoteUploads.set(key, bytes);
      return Response.json({ size: bytes.length, sha256: sha });
    }
    if (url.pathname === '/api/peers/store' && method === 'DELETE') {
      const key = url.searchParams.get('key') || '';
      remoteDeletes.push(key);
      remoteUploads.delete(key);
      return Response.json({ deleted: 1 });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests):
// in a non-isolated `bun test` the shared singleton may already point at
// another file's database or be closed by it.
const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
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
} = await import('./index');
import type { BackupConfigWithEndpoints } from './index';
const { PeerChunkStore, createPeerChunkStore } = await import('./dedup-peer-store');
const { cleanupPeerRunObjectsForHistory, reconcilePeerRunObjectsAtStartup } = await import(
  './dedup-peer-cleanup'
);
const { syncDeliveryErrorsFromReport } = await import('@/lib/peer/reports');
const { deliveryStateForHistoryRow } = await import('@/lib/peer/delivery-state');
const { listPeerRunObjectKeysByHistory } = await import('@/lib/peer/run-objects');
const { generatePeerToken } = await import('@/lib/peer/tokens');
const {
  listStagedObjects,
  stagedObjectDigest,
  stagedObjectExists,
  writeStagedObject,
} = await import('@/lib/peer/staging');
const { POST: ackPost } = await import('@/app/api/peers/agent/ack/route');
const { catalogBaseHash, peerDedupBaseDir, peerDedupDir, peerDedupIndexDir } = await import(
  '@/lib/peer/dedup-catalog'
);

const activeKey = await generateAgeKeyPair();
await db.insert(ageKeys).values({
  id: 'age-key-peer-dedup',
  label: 'Peer dedup test key',
  identity: activeKey.identity,
  recipient: activeKey.recipient,
  status: 'active',
  createdAt: new Date(),
  updatedAt: new Date(),
});

afterAll(async () => {
  mock.module('@/lib/net/pinned-fetch', () => realPinned);
  mock.module('@/lib/notify/success-ping', () => realSuccessPing);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  if (previousAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
  else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousAllow;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

const { CHUNKER_V1, serializeChunkManifest } = await import('@/lib/dedup');

function manifestBytesFor(packIds: string[]): Buffer {
  return serializeChunkManifest({
    format: 'lazybackup-chunks',
    version: 2,
    createdAt: '2026-12-01T00:00:00.000Z',
    archive: 'peer-dedup.tar.gz',
    encoding: 'gzip-members',
    encryption: null,
    chunker: { ...CHUNKER_V1 },
    packs: [...packIds].sort(),
    store: '../.lazybackup-chunks',
    chunks: packIds.map((_, n) => n.toString(16).padStart(64, '0')),
    rawSize: 1,
    contentSha256: 'ab'.repeat(32),
  });
}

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

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function insertPeer(id: string, overrides: Partial<typeof peers.$inferInsert> = {}) {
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

async function insertConfig(
  config: BackupConfigWithEndpoints & { id: string; sourcePath: string; destinationPath: string }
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
    enableVersioning?: boolean;
    bandwidthLimitKbps?: number | null;
  }
): BackupConfigWithEndpoints {
  return {
    id: options.id,
    name: 'Peer dedup',
    sourceKind: 'local',
    destinationKind: 'peer',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationPath: options.destinationPath,
    destinationPeer: peer,
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: true,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: options.enableVersioning ?? true,
    versionsToKeep: 10,
    enableFileRetention: false,
    bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    sourceGitRepo: null,
  };
}

async function insertHistoryRow(
  id: string,
  config: BackupConfigWithEndpoints,
  options: { status?: string; artifactPath?: string | null } = {}
) {
  await db.insert(backupHistory).values({
    id,
    configId: config.id,
    startTime: new Date(),
    status: options.status ?? 'running',
    artifactPath: options.artifactPath ?? null,
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
  });
}

async function readHistory(id: string) {
  const row = await db.query.backupHistory.findFirst({
    where: (rows, { eq }) => eq(rows.id, id),
  });
  if (!row) throw new Error(`Missing history row ${id}`);
  return row;
}

async function runBackup(config: BackupConfigWithEndpoints & { id: string; sourcePath: string; destinationPath: string }, historyId: string) {
  const existing = await db.query.backupConfigs.findFirst({
    where: (rows, { eq }) => eq(rows.id, config.id),
  });
  if (!existing) await insertConfig(config);
  await insertHistoryRow(historyId, config);
  await executeBackup(config, historyId);
  return readHistory(historyId);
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

async function setupSource(name: string): Promise<string> {
  const sourceDir = path.join(root, name);
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'big.bin'), makeIncompressible(31, 420 * 1024));
  await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version one\n');
  return sourceDir;
}

beforeEach(async () => {
  pings.length = 0;
  remoteUploads.clear();
  remoteDeletes.length = 0;
  pinnedError = null;
  await db.delete(peerRunObjects);
  await db.delete(peerDeletes);
  await db.delete(peerRecalls);
  await db.delete(backupHistory);
  await db.delete(backupConfigs);
  await db.delete(peers);
  await fs.rm(path.join(storageRoot, 'peers-staging'), { recursive: true, force: true });
  await fs.rm(path.join(storageRoot, 'peers-dedup'), { recursive: true, force: true });
});

describe('dedup Bro Space mailbox end-to-end', () => {
  test('stages packs/indexes/manifest, delivers only after the last ACK, pings once, and reuses the catalog on the next run', async () => {
    const sourceDir = await setupSource('src-mailbox');
    const { peer, token } = await insertPeer('peer_mailbox');
    const config = peerConfig(peer, {
      id: 'cfg-mailbox-dedup',
      sourcePath: sourceDir,
      destinationPath: 'folders/web',
    });

    const history1 = await runBackup(config, 'hist-mailbox-1');
    expect(history1.status).toBe('success');
    expect(history1.mailboxPending).toBe(true);
    expect(history1.artifactPath).toMatch(
      /^peer:\/\/peer_mailbox\/folders\/web\/\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\/peer-dedup\.tar\.gz\.chunks\.json$/
    );
    expect(history1.logOutput).toContain('Deduplicated storage:');
    await flush();
    expect(pings).toEqual([]);

    const staged1 = await listStagedObjects(peer.id);
    const keys1 = staged1.map((o) => o.key);
    const packs1 = keys1.filter((key) => key.includes('/.lazybackup-chunks/packs/'));
    const indexes1 = keys1.filter((key) => key.includes('/.lazybackup-chunks/index/'));
    const manifests1 = keys1.filter((key) => key.endsWith('.chunks.json'));
    expect(packs1.length).toBeGreaterThan(0);
    expect(indexes1).toHaveLength(packs1.length);
    expect(manifests1).toHaveLength(1);
    expect(keys1).toHaveLength(packs1.length * 2 + 1);
    for (const key of [...packs1, ...indexes1]) {
      expect(key.startsWith('folders/web/.lazybackup-chunks/')).toBe(true);
    }

    const base = 'folders/web';
    const catalogBase = peerDedupBaseDir(peer.id, base);
    expect(catalogBase.endsWith(catalogBaseHash(base))).toBe(true);
    const catalogIndexFiles = await fs.readdir(path.join(catalogBase, 'index'));
    expect(catalogIndexFiles.sort()).toEqual(
      indexes1.map((key) => path.posix.basename(key)).sort()
    );
    const manifestRel = manifests1[0]!.slice(`${base}/`.length);
    const catalogManifest = path.join(catalogBase, 'manifests', ...manifestRel.split('/'));
    expect((await fs.readFile(catalogManifest)).length).toBeGreaterThan(0);

    const tracked1 = await db.select().from(peerRunObjects);
    expect(tracked1).toHaveLength(keys1.length);
    expect(tracked1.every((row) => !row.acked)).toBe(true);

    // ACK the manifest first: the run must stay pending until every object lands.
    const manifestKey = manifests1[0]!;
    await ackStagedKey(peer.id, token, manifestKey);
    await flush();
    expect((await readHistory('hist-mailbox-1')).mailboxPending).toBe(true);
    expect(pings).toEqual([]);
    const remaining = keys1.filter((key) => key !== manifestKey);
    for (let index = 0; index < remaining.length; index += 1) {
      await ackStagedKey(peer.id, token, remaining[index]!);
      await flush();
      const row = await readHistory('hist-mailbox-1');
      const expectedPending = index < remaining.length - 1;
      expect(row.mailboxPending).toBe(expectedPending);
      if (expectedPending) expect(pings).toEqual([]);
    }
    expect(pings.map((p) => p.historyId)).toEqual(['hist-mailbox-1']);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await listStagedObjects(peer.id)).toEqual([]);

    // Change one small file: the next run only stages the new pack/index + manifest.
    await fs.writeFile(path.join(sourceDir, 'small.txt'), 'version two\n');
    const history2 = await runBackup(config, 'hist-mailbox-2');
    expect(history2.status).toBe('success');
    expect(history2.mailboxPending).toBe(true);
    const staged2Keys = (await listStagedObjects(peer.id)).map((o) => o.key);
    const newPacks = staged2Keys.filter((key) => key.includes('/.lazybackup-chunks/packs/'));
    const newIndexes = staged2Keys.filter((key) => key.includes('/.lazybackup-chunks/index/'));
    const newManifests = staged2Keys.filter((key) => key.endsWith('.chunks.json'));
    expect(newPacks).toHaveLength(1);
    expect(newIndexes).toHaveLength(newPacks.length);
    expect(newManifests).toHaveLength(1);
    expect(staged2Keys).toHaveLength(newPacks.length * 2 + 1);
    // Old packs/indexes are not staged again; reuse came from the catalog.
    for (const oldKey of [...packs1, ...indexes1]) {
      expect(staged2Keys).not.toContain(oldKey);
    }
    expect(history2.transferredSize!).toBeLessThan(history1.totalSize!);

    for (const key of staged2Keys) {
      await ackStagedKey(peer.id, token, key);
    }
    await flush();
    expect((await readHistory('hist-mailbox-2')).mailboxPending).toBe(false);
    expect(pings.map((p) => p.historyId).sort()).toEqual([
      'hist-mailbox-1',
      'hist-mailbox-2',
    ]);
  });
});

describe('dedup Bro Space direct transport end-to-end', () => {
  test('uploads packs/indexes/manifest over the peer store HTTP seam and is delivered immediately', async () => {
    const sourceDir = await setupSource('src-direct');
    const { peer } = await insertPeer('peer_direct', {
      transport: 'direct',
      remoteBaseUrl: 'http://peer.test:3000',
      outboundToken: 'lbpeer_' + 'd'.repeat(64),
    });
    const config = peerConfig(peer, {
      id: 'cfg-direct-dedup',
      sourcePath: sourceDir,
      destinationPath: 'folders/direct',
    });

    const history = await runBackup(config, 'hist-direct-1');
    expect(history.status).toBe('success');
    expect(history.mailboxPending).toBe(false);
    expect(history.artifactPath).toMatch(
      /^peer:\/\/peer_direct\/folders\/direct\/\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\/peer-dedup\.tar\.gz\.chunks\.json$/
    );
    await flush();
    expect(pings.map((p) => p.historyId)).toEqual(['hist-direct-1']);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await listStagedObjects(peer.id)).toEqual([]);

    const keys = [...remoteUploads.keys()];
    const packKeys = keys.filter((key) => key.includes('/.lazybackup-chunks/packs/'));
    const indexKeys = keys.filter((key) => key.includes('/.lazybackup-chunks/index/'));
    const manifestKeys = keys.filter((key) => key.endsWith('.chunks.json'));
    expect(packKeys.length).toBeGreaterThan(0);
    expect(indexKeys).toHaveLength(packKeys.length);
    expect(manifestKeys).toHaveLength(1);
    const manifestKey = manifestKeys[0]!;
    expect(manifestKey.startsWith('folders/direct/')).toBe(true);
    expect(history.artifactPath).toBe(`peer://peer_direct/${manifestKey}`);
    for (const key of packKeys) {
      const bytes = remoteUploads.get(key)!;
      const packId = path.posix.basename(key, '.pack');
      expect(packId).toHaveLength(64);
      expect(sha256Hex(bytes)).toBe(packId);
    }
    // Catalog mirrors indexes + manifest only.
    const catalogIndexFiles = await fs.readdir(
      peerDedupIndexDir(peer.id, 'folders/direct')
    );
    expect(catalogIndexFiles).toHaveLength(indexKeys.length);
  });
});

describe('dedup Bro Space failure cleanup', () => {
  test('cleans staged files, tombstones acked keys, drops catalog copies and tracking rows', async () => {
    const { peer, token } = await insertPeer('peer_fail');
    const config = peerConfig(peer, {
      id: 'cfg-fail',
      sourcePath: path.join(root, 'unused-src'),
      destinationPath: 'folders/fail',
    });
    await insertConfig(config);
    const base = 'folders/fail';
    const manifestRel = '2026-02-01_00-00-00/peer-dedup.tar.gz.chunks.json';
    const manifestKey = `${base}/${manifestRel}`;
    await insertHistoryRow('hist-fail', config, {
      status: 'failed',
      artifactPath: `peer://${peer.id}/${manifestKey}`,
    });
    const store = new PeerChunkStore({
      peer,
      base,
      historyId: 'hist-fail',
      configId: config.id,
    });
    const packPBytes = Buffer.from('failure-pack-p');
    const packQBytes = Buffer.from('failure-pack-q');
    const fileP = path.join(root, 'fail-p.bin');
    const fileQ = path.join(root, 'fail-q.bin');
    await fs.writeFile(fileP, packPBytes);
    await fs.writeFile(fileQ, packQBytes);
    const packP = sha256Hex(packPBytes);
    const packQ = sha256Hex(packQBytes);
    const indexBytes = (packId: string, size: number) =>
      new TextEncoder().encode(
        JSON.stringify({
          format: 'lazybackup-chunk-index',
          version: 1,
          pack: packId,
          packSize: size,
          encryption: 'none',
          chunks: [['cd'.repeat(32), 0, size]],
        })
      );
    await store.putPack(packP, fileP);
    await store.putIndex(`${packP}.idx`, indexBytes(packP, packPBytes.length));
    await store.putPack(packQ, fileQ);
    await store.putIndex(`${packQ}.idx`, indexBytes(packQ, packQBytes.length));
    await store.putManifest(manifestRel, manifestBytesFor([packP, packQ]));

    const packPKey = `${base}/.lazybackup-chunks/packs/${packP}.pack`;
    const packQKey = `${base}/.lazybackup-chunks/packs/${packQ}.pack`;
    // Some objects are ACKed (already on the peer), the rest are still staged.
    await ackStagedKey(peer.id, token, packPKey);
    expect(await db.select().from(peerRunObjects)).toHaveLength(5);

    const result = await cleanupPeerRunObjectsForHistory('hist-fail');
    expect(result.processedRows).toBe(5);
    expect(await listStagedObjects(peer.id)).toEqual([]);
    const deletes = await db.select().from(peerDeletes);
    expect(deletes.map((row) => row.objectKey)).toEqual([packPKey]);
    expect(deletes[0]!.status).toBe('pending');
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await fs.readdir(peerDedupDir(peer.id)).catch(() => [])).toEqual([]);
    expect(await stagedObjectExists(peer.id, packQKey)).toBe(false);
  });

  test('an identical pack re-staged by a later run is not deleted by the failed run cleanup', async () => {
    const { peer, token } = await insertPeer('peer_ref');
    const config = peerConfig(peer, {
      id: 'cfg-ref',
      sourcePath: path.join(root, 'unused-ref'),
      destinationPath: 'folders/ref',
    });
    await insertConfig(config);
    const base = 'folders/ref';
    const manifestRel = '2026-02-02_00-00-00/peer-dedup.tar.gz.chunks.json';
    await insertHistoryRow('hist-ref-fail', config, {
      status: 'failed',
      artifactPath: `peer://${peer.id}/${base}/${manifestRel}`,
    });
    const failedStore = new PeerChunkStore({
      peer,
      base,
      historyId: 'hist-ref-fail',
      configId: config.id,
    });
    const sharedPackBytes = Buffer.from('shared-pack-bytes');
    const otherPackBytes = Buffer.from('other-pack-bytes');
    const sharedFile = path.join(root, 'shared.bin');
    const otherFile = path.join(root, 'other.bin');
    await fs.writeFile(sharedFile, sharedPackBytes);
    await fs.writeFile(otherFile, otherPackBytes);
    const sharedPackId = sha256Hex(sharedPackBytes);
    const otherPackId = sha256Hex(otherPackBytes);
    const sharedKey = `${base}/.lazybackup-chunks/packs/${sharedPackId}.pack`;
    await failedStore.putPack(sharedPackId, sharedFile);
    await failedStore.putIndex(
      `${sharedPackId}.idx`,
      new TextEncoder().encode(
        JSON.stringify({
          format: 'lazybackup-chunk-index',
          version: 1,
          pack: sharedPackId,
          packSize: sharedPackBytes.length,
          encryption: 'none',
          chunks: [['ef'.repeat(32), 0, sharedPackBytes.length]],
        })
      )
    );
    await failedStore.putPack(otherPackId, otherFile);
    await failedStore.putManifest(manifestRel, manifestBytesFor([sharedPackId, otherPackId]));

    // Later run stages the identical pack (same content-addressed key).
    await insertHistoryRow('hist-ref-later', config, { status: 'success' });
    const laterStore = new PeerChunkStore({
      peer,
      base,
      historyId: 'hist-ref-later',
      configId: config.id,
    });
    await laterStore.putPack(sharedPackId, sharedFile);

    await cleanupPeerRunObjectsForHistory('hist-ref-fail');

    // The later run's staged copy and tracking row survive; no tombstone for it.
    expect(await stagedObjectExists(peer.id, sharedKey)).toBe(true);
    const deletes = await db.select().from(peerDeletes);
    expect(deletes.map((row) => row.objectKey)).not.toContain(sharedKey);
    const laterRows = await db
      .select()
      .from(peerRunObjects)
      .where(eq(peerRunObjects.historyId, 'hist-ref-later'));
    expect(laterRows).toHaveLength(1);
    // The failed run's other objects and rows are gone.
    const failedRows = await db
      .select()
      .from(peerRunObjects)
      .where(eq(peerRunObjects.historyId, 'hist-ref-fail'));
    expect(failedRows).toHaveLength(0);
    expect(await stagedObjectExists(peer.id, `${base}/.lazybackup-chunks/packs/${otherPackId}.pack`)).toBe(false);
    expect(await stagedObjectExists(peer.id, `${base}/${manifestRel}`)).toBe(false);
    // Its catalog manifest copy is dropped; acked key cleanup still works.
    expect(await fs.readdir(peerDedupDir(peer.id)).catch(() => [])).not.toEqual([]);
    expect(
      await fs.stat(path.join(peerDedupBaseDir(peer.id, base), 'manifests', ...manifestRel.split('/'))).catch(() => null)
    ).toBeNull();
    // Touch token so the ACK helper import remains exercised in this suite.
    expect(token.length).toBeGreaterThan(0);
  });

  test('executeBackup failure path cleans staged objects of a dedup peer run', async () => {
    const sourceDir = await setupSource('src-fail-path');
    const { peer } = await insertPeer('peer_fail_path');
    const config = peerConfig(peer, {
      id: 'cfg-fail-path',
      sourcePath: sourceDir,
      destinationPath: 'folders/fail-path',
    });
    await insertConfig(config);
    await insertHistoryRow('hist-fail-path', config);

    const originalPutIndex = PeerChunkStore.prototype.putIndex;
    PeerChunkStore.prototype.putIndex = async function () {
      throw new Error('injected index upload failure');
    };
    try {
      const error = await executeBackup(config, 'hist-fail-path').catch((err) => err);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/injected index upload failure/);
    } finally {
      PeerChunkStore.prototype.putIndex = originalPutIndex;
    }

    const row = await readHistory('hist-fail-path');
    expect(row.status).toBe('failed');
    expect(row.mailboxPending).toBe(false);
    expect(await listStagedObjects(peer.id)).toEqual([]);
    expect(await db.select().from(peerRunObjects)).toHaveLength(0);
    expect(await fs.readdir(peerDedupDir(peer.id)).catch(() => [])).toEqual([]);
  });
});

describe('dedup Bro Space delivery errors and startup sweep', () => {
  test('a peer report naming a tracked pack key marks the pending run failed delivery', async () => {
    const sourceDir = await setupSource('src-report');
    const { peer } = await insertPeer('peer_report');
    const config = peerConfig(peer, {
      id: 'cfg-report',
      sourcePath: sourceDir,
      destinationPath: 'folders/report',
    });
    const history = await runBackup(config, 'hist-report');
    expect(history.mailboxPending).toBe(true);
    const staged = await listStagedObjects(peer.id);
    const packKey = staged.find((o) => o.key.includes('/.lazybackup-chunks/packs/'))!.key;
    const errorText = `Pull ${packKey}: Quota exceeded`;

    const updated = await syncDeliveryErrorsFromReport(peer.id, errorText);
    expect(updated).toBe(1);
    const row = await readHistory('hist-report');
    expect(row.deliveryError).toBe(errorText);
    const tracked = await listPeerRunObjectKeysByHistory([row.id]);
    expect(
      deliveryStateForHistoryRow({
        ...row,
        trackedObjectKeys: tracked.get(row.id),
        backupConfig: { destinationKind: 'peer', destinationPeer: peer },
      })
    ).toBe('failed');
  });

  test('startup sweep cleans failed/orphan runs, drops fully-acked success rows and keeps pending ones', async () => {
    const { peer, token } = await insertPeer('peer_start');
    const config = peerConfig(peer, {
      id: 'cfg-start',
      sourcePath: path.join(root, 'unused-start'),
      destinationPath: 'folders/start',
    });
    await insertConfig(config);
    const base = 'folders/start';
    const manifestRel = '2026-02-03_00-00-00/peer-dedup.tar.gz.chunks.json';

    // Failed run with staged objects and catalog copies.
    await insertHistoryRow('hist-start-fail', config, {
      status: 'failed',
      artifactPath: `peer://${peer.id}/${base}/${manifestRel}`,
    });
    const failedStore = createPeerChunkStore({
      peer,
      base,
      historyId: 'hist-start-fail',
      configId: config.id,
    });
    const packBytes = Buffer.from('startup-failed-pack');
    const packFile = path.join(root, 'startup-failed.bin');
    await fs.writeFile(packFile, packBytes);
    const packId = sha256Hex(packBytes);
    await failedStore.putPack(packId, packFile);
    await failedStore.putIndex(
      `${packId}.idx`,
      new TextEncoder().encode(
        JSON.stringify({
          format: 'lazybackup-chunk-index',
          version: 1,
          pack: packId,
          packSize: packBytes.length,
          encryption: 'none',
          chunks: [['aa'.repeat(32), 0, packBytes.length]],
        })
      )
    );
    await failedStore.putManifest(manifestRel, manifestBytesFor([packId]));

    // Orphan tracking row whose history row is gone (staged key + acked on peer).
    const orphanBase = 'folders/orphan';
    const orphanPackBytes = Buffer.from('orphan-pack');
    const orphanPackId = sha256Hex(orphanPackBytes);
    const orphanKey = `${orphanBase}/.lazybackup-chunks/packs/${orphanPackId}.pack`;
    const orphanSource = path.join(root, 'orphan-src.bin');
    await fs.writeFile(orphanSource, orphanPackBytes);
    await writeStagedObject(peer.id, orphanKey, orphanSource);
    await db.run(sql`PRAGMA foreign_keys = OFF`);
    await db.insert(peerRunObjects).values({
      historyId: 'hist-start-gone',
      peerId: peer.id,
      objectKey: orphanKey,
      acked: true,
      createdAt: new Date(),
    });
    await db.run(sql`PRAGMA foreign_keys = ON`);

    // Successful fully acked run -> housekeeping drops rows.
    await insertHistoryRow('hist-start-ok', config, {
      status: 'success',
      artifactPath: `peer://${peer.id}/${base}/2026-02-05_00-00-00/ok.chunks.json`,
    });
    await db.insert(peerRunObjects).values([
      {
        historyId: 'hist-start-ok',
        peerId: peer.id,
        objectKey: `${base}/.lazybackup-chunks/packs/${'b'.repeat(64)}.pack`,
        acked: true,
        createdAt: new Date(),
      },
      {
        historyId: 'hist-start-ok',
        peerId: peer.id,
        objectKey: `${base}/.lazybackup-chunks/index/${'b'.repeat(64)}.idx.age`,
        acked: true,
        createdAt: new Date(),
      },
    ]);

    // Successful run with one unacked object stays tracked.
    await insertHistoryRow('hist-start-partial', config, {
      status: 'success',
      artifactPath: `peer://${peer.id}/${base}/2026-02-04_00-00-00/partial.chunks.json`,
    });
    await db.insert(peerRunObjects).values([
      {
        historyId: 'hist-start-partial',
        peerId: peer.id,
        objectKey: `${base}/.lazybackup-chunks/packs/${'c'.repeat(64)}.pack`,
        acked: true,
        createdAt: new Date(),
      },
      {
        historyId: 'hist-start-partial',
        peerId: peer.id,
        objectKey: `${base}/.lazybackup-chunks/index/${'c'.repeat(64)}.idx.age`,
        acked: false,
        createdAt: new Date(),
      },
    ]);

    const summary = await reconcilePeerRunObjectsAtStartup();
    expect(summary.failedRunsCleaned).toBe(2);
    expect(summary.deliveredRuns).toBe(1);

    // Failed run cleaned.
    expect(
      await db
        .select()
        .from(peerRunObjects)
        .where(eq(peerRunObjects.historyId, 'hist-start-fail'))
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(peerRunObjects)
        .where(eq(peerRunObjects.historyId, 'hist-start-gone'))
    ).toHaveLength(0);
    expect(await stagedObjectExists(peer.id, orphanKey)).toBe(false);
    expect(await stagedObjectExists(peer.id, `${base}/.lazybackup-chunks/packs/${packId}.pack`)).toBe(false);
    expect(await stagedObjectExists(peer.id, `${base}/${manifestRel}`)).toBe(false);
    expect(await fs.readdir(peerDedupBaseDir(peer.id, base)).catch(() => [])).toEqual([]);
    // Orphan acked key was tombstoned on the peer.
    const deletes = await db
      .select()
      .from(peerDeletes)
      .where(eq(peerDeletes.objectKey, orphanKey));
    expect(deletes).toHaveLength(1);

    // Successfully delivered rows deleted; pending run kept.
    expect(
      await db
        .select()
        .from(peerRunObjects)
        .where(eq(peerRunObjects.historyId, 'hist-start-ok'))
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(peerRunObjects)
        .where(eq(peerRunObjects.historyId, 'hist-start-partial'))
    ).toHaveLength(2);
    expect(token.length).toBeGreaterThan(0);
  });
});
