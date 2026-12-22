import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-peer-direct-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;

const realPinned = { ...(await import('@/lib/net/pinned-fetch')) };
const realPairing = { ...(await import('@/lib/peer/pairing')) };
let unsupportedDirectCheck = false;
let remoteRoot = '';
let hostPeerId = 'host_a';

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

mock.module('@/lib/net/pinned-fetch', () => ({
  ...realPinned,
  pinnedFetch: async (
    rawUrl: string,
    _policy: unknown,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: unknown;
    }
  ) => {
    const url = new URL(rawUrl);
    const method = (init?.method || 'GET').toUpperCase();
    if (url.pathname === '/api/peers/store/check' && method === 'POST') {
      if (unsupportedDirectCheck) {
        return Response.json({ error: 'Not found' }, { status: 404 });
      }
      const { POST: storeCheck } = await import(
        '@/app/api/peers/store/check/route'
      );
      const headers = init?.headers ?? {};
      const auth = headers.Authorization ?? headers.authorization ?? '';
      const rawBody = await readBody(init?.body);
      const req = new NextRequest('http://friend.test/api/peers/store/check', {
        method: 'POST',
        headers: {
          authorization: auth,
          'Content-Type': 'application/json',
        },
        body: rawBody.toString('utf8'),
      });
      return storeCheck(req);
    }
    if (url.pathname === '/api/peers/store' && method === 'PUT') {
      const key = url.searchParams.get('key');
      if (!key) return Response.json({ error: 'missing key' }, { status: 400 });
      const bytes = await readBody(init?.body);
      const sha = createHash('sha256').update(bytes).digest('hex');
      const headers = init?.headers ?? {};
      const expected = headers['X-Lazybro-Sha256'] ?? headers['x-lazybro-sha256'];
      if (expected && expected.toLowerCase() !== sha) {
        return Response.json({ error: 'Checksum mismatch' }, { status: 422 });
      }
      const dest = path.join(remoteRoot, hostPeerId, key);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, bytes);
      return Response.json({ size: bytes.length, sha256: sha });
    }
    if (url.pathname === '/api/peers/store' && method === 'DELETE') {
      const key = url.searchParams.get('key') || '';
      await fs.rm(path.join(remoteRoot, hostPeerId, key), { force: true });
      return Response.json({ deleted: 1 });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  },
}));

const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const {
  landChunkedArtifact,
  chunkManifestName,
} = await import('@/lib/dedup');
const {
  backupConfigs,
  backupHistory,
  peerChecks,
  peerDeletes,
  peerRecalls,
  peerRunObjects,
  peers,
  verifyRuns,
} = schema;
const {
  loadVerifyConfig,
  startVerifyJob,
  startRepairJob,
  resetVerifyJobsForTests,
  getVerifyRunView,
} = await import('./verify-runs');
const { resetRestoreLocksForTests } = await import('./concurrent-run');
const { parseArtifactDamage } = await import('./artifact-damage');
const { createPeerChunkStore } = await import('./dedup-peer-store');
const {
  peerDedupIndexDir,
  readCatalogIndex,
} = await import('@/lib/peer/dedup-catalog');
const {
  generatePeerToken,
  hashPeerToken,
} = await import('@/lib/peer/tokens');

beforeEach(async () => {
  await testDb.delete(peerChecks);
  await testDb.delete(verifyRuns);
  await testDb.delete(peerRunObjects);
  await testDb.delete(peerDeletes);
  await testDb.delete(peerRecalls);
  await testDb.delete(backupHistory);
  await testDb.delete(backupConfigs);
  await testDb.delete(peers);
  resetVerifyJobsForTests();
  resetRestoreLocksForTests();
  unsupportedDirectCheck = false;
  const storage = await fs.mkdtemp(path.join(root, 'direct-storage-'));
  process.env.BACKUP_STORAGE_PATH = storage;
  remoteRoot = path.join(storage, 'peers');
  hostPeerId = 'host_a';
});

afterAll(async () => {
  mock.module('@/lib/net/pinned-fetch', () => realPinned);
  mock.module('@/lib/peer/pairing', () => realPairing);
  mock.module('@/lib/db', () => realDbExports);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  if (previousStorage === undefined) delete process.env.BACKUP_STORAGE_PATH;
  else process.env.BACKUP_STORAGE_PATH = previousStorage;
  client.close();
  await fs.rm(root, { recursive: true, force: true });
});

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq}`;
}

async function seedDirect() {
  const base = 'backups/demo';
  const tokenBInbound = generatePeerToken();
  const tokenAOutbound = generatePeerToken();
  const [friend] = await testDb
    .insert(peers)
    .values({
      id: 'friend_b',
      name: 'Friend B',
      remoteBaseUrl: 'http://friend.test',
      remotePeerId: 'host_a',
      outboundToken: tokenAOutbound.token,
      inboundTokenHash: tokenBInbound.hash,
      inboundTokenPrefix: tokenBInbound.prefix,
      quotaBytes: 256 * 1024 * 1024,
      usedBytes: 0,
      transport: 'direct',
      status: 'active',
      remoteFeatures: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    .returning();
  // Remote friend's row for us (auth on POST /api/peers/store/check).
  await testDb.insert(peers).values({
    id: hostPeerId,
    name: 'Host A',
    remoteBaseUrl: '',
    remotePeerId: 'friend_b',
    outboundToken: 'other',
    inboundTokenHash: hashPeerToken(tokenAOutbound.token),
    inboundTokenPrefix: tokenAOutbound.prefix,
    quotaBytes: 256 * 1024 * 1024,
    usedBytes: 0,
    transport: 'mailbox',
    status: 'active',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const configId = nextId('cfg');
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `Direct peer config ${configId}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(root, 'source'),
    destinationKind: 'peer',
    destinationPeerId: friend!.id,
    destinationPath: base,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
  });
  const historyId = nextId('hist');
  const manifestRelPath = `v1/${chunkManifestName('app.tar.gz')}`;
  const manifestKey = `${base}/${manifestRelPath}`;
  await testDb.insert(backupHistory).values({
    id: historyId,
    configId,
    startTime: new Date(Date.now() - 60_000),
    endTime: new Date(Date.now() - 30_000),
    status: 'success',
    artifactPath: `peer://${friend!.id}/${manifestKey}`,
    artifactSha256: null,
    configSnapshot: JSON.stringify({
      enableDedup: true,
      destinationKind: 'peer',
      destinationPath: base,
    }),
  });
  const gz = gzipSync(Buffer.from('direct peer verify payload '.repeat(20_000)));
  const sourceFile = path.join(root, `direct-src-${historyId}.gz`);
  await fs.writeFile(sourceFile, gz);
  const store = createPeerChunkStore({
    peer: friend!,
    base,
    historyId,
    configId,
  });
  const landed = await landChunkedArtifact({
    localFilePath: sourceFile,
    archiveName: 'app.tar.gz',
    store,
    manifestRelPath,
    encryption: null,
  });
  await testDb
    .update(backupHistory)
    .set({ artifactSha256: landed.manifestSha256 })
    .where(eq(backupHistory.id, historyId));
  // Direct successful runs drop their tracking rows after delivery.
  await testDb.delete(peerRunObjects).where(eq(peerRunObjects.peerId, friend!.id));
  const indexName = (await fs.readdir(peerDedupIndexDir(friend!.id, base))).find(
    (name) => name.endsWith('.idx')
  )!;
  const packId = indexName.replace(/\.idx$/, '');
  const packKey = `${base}/.lazybackup-chunks/packs/${packId}.pack`;
  const indexKey = `${base}/.lazybackup-chunks/index/${indexName}`;
  const manifestDiskKey = manifestKey;
  return {
    base,
    configId,
    friend: friend!,
    historyId,
    manifestRelPath,
    manifestKey,
    indexName,
    packId,
    packKey,
    indexKey,
    manifestDiskKey,
    landed,
    store,
  };
}

function remotePath(key: string): string {
  return path.join(remoteRoot, hostPeerId, key);
}

async function startVerify(configId: string, readData = false) {
  return startVerifyJob({
    config: (await loadVerifyConfig(configId)) as never,
    readData,
    triggeredBy: 'session',
    manual: true,
  });
}

describe('direct-transport peer verify + repair', () => {
  test('quick/deep checks run synchronously; known damage is re-hashed by quick checks', async () => {
    const setup = await seedDirect();
    const quick = await startVerify(setup.configId, false);
    const quickView = await quick.done;
    expect(quickView.status).toBe('ok');
    expect((quickView.result as { destinationKind: string }).destinationKind).toBe('peer');
    expect((quickView.result as { readData: boolean }).readData).toBe(false);
    expect(await testDb.select().from(peerChecks)).toHaveLength(0);

    const deep = await startVerify(setup.configId, true);
    expect((await deep.done).status).toBe('ok');
    expect((await deep.done).readData).toBe(true);

    // Corrupt the pack on the friend's disk (same size): quick metadata alone
    // cannot see it, but the known-damage recheck hashes it.
    const packFile = remotePath(setup.packKey);
    const original = await fs.readFile(packFile);
    const corrupt = Buffer.from(original);
    corrupt[Math.floor(corrupt.length / 2)] ^= 0x01;
    await fs.writeFile(packFile, corrupt);

    const deep2 = await startVerify(setup.configId, true);
    const deepView = await deep2.done;
    expect(deepView.status).toBe('problems');
    const damages = deepView.result as {
      damage: { packs: string[] };
      issues: Array<{ code: string }>;
    };
    expect(damages.damage.packs).toContain(setup.packId);
    expect(damages.issues.some((i) => i.code === 'peer-pack-corrupt')).toBe(true);

    const quick2 = await startVerify(setup.configId, false);
    const quickView2 = await quick2.done;
    expect(quickView2.status).toBe('problems');
    expect((quickView2.result as { damage: { packs: string[] } }).damage.packs).toContain(
      setup.packId
    );
  });

  test('re-uploads a missing index directly from the catalog', async () => {
    const setup = await seedDirect();
    const catalogBytes = await readCatalogIndex(setup.friend.id, setup.base, setup.indexName);
    await fs.rm(remotePath(setup.indexKey), { force: true });

    const verify = await startVerify(setup.configId, false);
    const view = await verify.done;
    expect(view.status).toBe('problems');
    expect((view.result as { damage: { indexes: string[] } }).damage.indexes).toContain(
      setup.indexName
    );

    const repairJob = await startRepairJob({
      config: (await loadVerifyConfig(setup.configId)) as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.status).toBe('ok');
    const payload = repairView.result as {
      repair: { reuploadedIndexes: string[]; skipped: Array<{ object: string }> };
      verify: { ok: boolean };
    };
    expect(payload.repair.reuploadedIndexes).toEqual([setup.indexName]);
    expect(payload.verify.ok).toBe(true);
    expect(await fs.readFile(remotePath(setup.indexKey))).toEqual(
      Buffer.from(catalogBytes)
    );
    const tracked = await testDb
      .select()
      .from(peerRunObjects)
      .where(eq(peerRunObjects.historyId, setup.historyId));
    expect(tracked).toHaveLength(0);
  });

  test('retires a damaged pack on direct transport, deletes files and marks runs damaged', async () => {
    const setup = await seedDirect();
    const packFile = remotePath(setup.packKey);
    const original = await fs.readFile(packFile);
    const corrupt = Buffer.from(original);
    corrupt[Math.floor(corrupt.length / 3)] ^= 0x04;
    await fs.writeFile(packFile, corrupt);

    const deep = await startVerify(setup.configId, true);
    expect((await deep.done).status).toBe('problems');
    const repairJob = await startRepairJob({
      config: (await loadVerifyConfig(setup.configId)) as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.status).toBe('problems');
    const payload = repairView.result as {
      repair: { retiredPacks: string[]; retiredIndexes: string[] };
      verify: { ok: boolean };
    };
    expect(payload.repair.retiredPacks).toContain(setup.packId);
    expect(payload.repair.retiredIndexes).toContain(setup.indexName);
    expect(payload.verify.ok).toBe(false);
    await expect(fs.stat(packFile)).rejects.toThrow();
    await expect(fs.stat(remotePath(setup.indexKey))).rejects.toThrow();
    await expect(
      readCatalogIndex(setup.friend.id, setup.base, setup.indexName)
    ).rejects.toThrow();
    const hist = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, setup.historyId),
    });
    expect(parseArtifactDamage(hist?.artifactDamage)?.missingChunks).toBeGreaterThan(0);
  });

  test('404 from the direct check endpoint fails with an update-your-friend message', async () => {
    const setup = await seedDirect();
    unsupportedDirectCheck = true;
    const job = await startVerify(setup.configId, false);
    const view = await job.done;
    expect(view.status).toBe('failed');
    expect(view.errorMessage).toMatch(/update their instance/i);
    expect(await testDb.select().from(peerChecks)).toHaveLength(0);
  });
});
