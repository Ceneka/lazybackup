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
import { gzipSync } from 'zlib';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

process.env.NEXT_RUNTIME = 'nodejs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-peer-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;

const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
await runMigration(); // idempotent
const {
  landChunkedArtifact,
  materializeChunkedArtifact,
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
  completeWaitingPeerVerify,
  getVerifyRunView,
  resetVerifyJobsForTests,
  markInterruptedVerifyRuns,
  VerifyAlreadyRunningError,
  DedupVerifyUnsupportedError,
} = await import('./verify-runs');
const { resetRestoreLocksForTests } = await import('./concurrent-run');
const { parseArtifactDamage } = await import('./artifact-damage');
const { generatePeerToken, hashPeerToken } = await import('@/lib/peer/tokens');
const { createPeerChunkStore } = await import('./dedup-peer-store');
const {
  peerDedupIndexDir,
  readCatalogIndex,
} = await import('@/lib/peer/dedup-catalog');
const {
  deleteStagedObject,
  listStagedObjects,
  stagedObjectExists,
} = await import('@/lib/peer/staging');
const { runPeerSyncPass } = await import('@/lib/peer/sync-worker');
const {
  completePeerCheck,
  expireWaitingPeerChecks,
  listPendingPeerChecksForWork,
  loadPeerChecksForRun,
} = await import('@/lib/peer/checks');
const { POST: checkPost } = await import('@/app/api/peers/agent/check/route');
const { GET: workGet } = await import('@/app/api/peers/agent/work/route');
const { POST: pingPost } = await import('@/app/api/peers/agent/ping/route');
const { POST: cancelPost } = await import('@/app/api/verifications/[id]/cancel/route');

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
});

afterAll(async () => {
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

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function makeStorageDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(root, 'storage-'));
  process.env.BACKUP_STORAGE_PATH = dir;
  return dir;
}

async function insertPeer(id = nextId('peer'), overrides: Partial<typeof peers.$inferInsert> = {}) {
  const token = generatePeerToken();
  const [row] = await testDb
    .insert(peers)
    .values({
      id,
      name: `Friend ${id}`,
      remoteBaseUrl: '',
      remotePeerId: 'remote',
      outboundToken: 'outbound-token',
      inboundTokenHash: token.hash,
      inboundTokenPrefix: token.prefix,
      quotaBytes: 256 * 1024 * 1024,
      usedBytes: 0,
      transport: 'mailbox',
      status: 'active',
      remoteFeatures: JSON.stringify(['object-check']),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    })
    .returning();
  return { peer: row!, token: token.token };
}

async function insertPeerConfig(peerId: string, base = 'backups/demo') {
  const id = nextId('cfg');
  await testDb.insert(backupConfigs).values({
    id,
    name: `Peer config ${id}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(root, 'source'),
    destinationKind: 'peer',
    destinationPeerId: peerId,
    destinationPath: base,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
  });
  return id;
}

async function seedPeerBackup(options: {
  configId: string;
  peer: typeof peers.$inferSelect;
  base: string;
  relDir?: string;
  archiveName?: string;
  data?: Buffer;
  historyId?: string;
}) {
  const historyId = options.historyId ?? nextId('hist');
  const relDir = options.relDir ?? 'v1';
  const archiveName = options.archiveName ?? 'app.tar.gz';
  const manifestRelPath = `${relDir}/${chunkManifestName(archiveName)}`;
  const manifestKey = `${options.base}/${manifestRelPath}`;
  await testDb.insert(backupHistory).values({
    id: historyId,
    configId: options.configId,
    startTime: new Date(Date.now() - 60_000),
    endTime: new Date(Date.now() - 30_000),
    status: 'success',
    artifactPath: `peer://${options.peer.id}/${manifestKey}`,
    artifactSha256: null,
    configSnapshot: JSON.stringify({
      enableDedup: true,
      destinationKind: 'peer',
      destinationPath: options.base,
    }),
  });
  const gz = gzipSync(options.data ?? Buffer.from('peer verify payload '.repeat(20_000)));
  const sourceFile = path.join(root, `src-${historyId}.gz`);
  await fs.writeFile(sourceFile, gz);
  const store = createPeerChunkStore({
    peer: options.peer,
    base: options.base,
    historyId,
    configId: options.configId,
  });
  const landed = await landChunkedArtifact({
    localFilePath: sourceFile,
    archiveName,
    store,
    manifestRelPath,
    encryption: null,
  });
  await testDb
    .update(backupHistory)
    .set({ artifactSha256: landed.manifestSha256 })
    .where(eq(backupHistory.id, historyId));
  return {
    historyId,
    manifestRelPath,
    manifestKey,
    manifestSha256: landed.manifestSha256,
    sourceFile,
    gz,
    store,
    landed,
  };
}

async function markAllDelivered(peerId: string) {
  const staged = await listStagedObjects(peerId).catch(() => []);
  for (const object of staged) await deleteStagedObject(peerId, object.key);
  await testDb
    .delete(peerRunObjects)
    .where(eq(peerRunObjects.peerId, peerId));
}

function workRequest(token: string): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/agent/work', {
    headers: { authorization: `Bearer ${token}` },
  });
}

function checkRequest(token: string, results: unknown): NextRequest {
  return new NextRequest('http://127.0.0.1/api/peers/agent/check', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ results }),
  });
}

async function startPeerVerify(configId: string, readData = false) {
  const config = await loadVerifyConfig(configId);
  return startVerifyJob({
    config: config as never,
    readData,
    triggeredBy: 'session',
    manual: true,
  });
}

async function respondAllChecks(
  verifyId: string,
  token: string,
  override?: (check: Awaited<ReturnType<typeof loadPeerChecksForRun>>[number]) =>
    | { exists: boolean; size?: number; sha256?: string; error?: string }
    | undefined
) {
  const rows = await loadPeerChecksForRun(verifyId);
  const pending = rows.filter((row) => row.status === 'pending');
  const results = pending.map((row) => {
    const replaced = override?.(row);
    if (replaced) return { id: row.id, key: row.objectKey, ...replaced };
    return {
      id: row.id,
      key: row.objectKey,
      exists: true,
      size: row.expectSize,
      ...(row.hash ? { sha256: row.expectSha256 } : {}),
    };
  });
  const res = await checkPost(checkRequest(token, results));
  expect(res.status).toBe(200);
  return (await res.json()) as {
    ok: boolean;
    processed: number;
    completed: string[];
  };
}

function rowKind(objectKey: string): 'pack' | 'index' | 'manifest' {
  if (objectKey.includes('/packs/')) return 'pack';
  if (objectKey.includes('/index/')) return 'index';
  return 'manifest';
}

describe('peer feature ping + verify capability', () => {
  test('ping stores features and clears them when omitted', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const send = (body: Record<string, unknown>) =>
      pingPost(
        new NextRequest('http://127.0.0.1/api/peers/agent/ping', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        })
      );
    const withFeatures = await send({ features: ['object-check'] });
    expect(withFeatures.status).toBe(200);
    let row = await testDb.query.peers.findFirst({ where: eq(peers.id, peer.id) });
    expect(JSON.parse(row!.remoteFeatures!)).toEqual(['object-check']);

    const without = await send({});
    expect(without.status).toBe(200);
    row = await testDb.query.peers.findFirst({ where: eq(peers.id, peer.id) });
    expect(row!.remoteFeatures).toBeNull();

    const tooLong = await send({ features: ['x'.repeat(65)] });
    expect(tooLong.status).toBe(400);
    const tooMany = await send({ features: Array.from({ length: 17 }, (_, i) => `f${i}`) });
    expect(tooMany.status).toBe(400);
  });

  test('refuses peer verify (400) when object-check is not advertised', async () => {
    await makeStorageDir();
    const { peer } = await insertPeer(nextId('peer'), { remoteFeatures: null });
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    await expect(startPeerVerify(configId)).rejects.toBeInstanceOf(
      DedupVerifyUnsupportedError
    );
    const error = await startPeerVerify(configId).catch((e: unknown) => e);
    expect((error as Error).message).toMatch(/Update your friend's app/i);
  });
});

describe('mailbox peer verify waiting flow', () => {
  test('work/check round trip: ok, waiting survives restart, idempotent resend', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    const seeded = await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);

    const job = await startPeerVerify(configId, false);
    const waiting = await job.done;
    expect(waiting.status).toBe('waiting');
    expect(waiting.endTime).toBeNull();
    expect(waiting.result).not.toBeNull();
    expect(await loadPeerChecksForRun(job.id)).toHaveLength(3);

    const workRes = await workGet(workRequest(token));
    expect(workRes.status).toBe(200);
    const work = (await workRes.json()) as {
      checks: Array<{ id: string; key: string; hash: boolean }>;
    };
    expect(work.checks).toHaveLength(3);
    expect(work.checks.every((check) => check.hash === false)).toBe(true);
    expect(work.checks.some((c) => c.key.includes('/.lazybackup-chunks/packs/'))).toBe(true);

    // Simulated restart: waiting rows survive markInterrupted and in-memory jobs.
    resetVerifyJobsForTests();
    expect(await markInterruptedVerifyRuns()).toBe(0);
    const afterRestart = await getVerifyRunView(job.id);
    expect(afterRestart?.status).toBe('waiting');

    const checkRows = await loadPeerChecksForRun(job.id);
    const okResults = checkRows.map((row) => ({
      id: row.id,
      key: row.objectKey,
      exists: true,
      size: row.expectSize,
      ...(row.hash ? { sha256: row.expectSha256 } : {}),
    }));
    const res = await checkPost(checkRequest(token, okResults));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { processed: number; completed: string[] };
    expect(body.processed).toBe(3);
    expect(body.completed).toEqual([job.id]);

    const finished = await getVerifyRunView(job.id);
    expect(finished?.status).toBe('ok');
    expect((finished?.result as { ok: boolean }).ok).toBe(true);
    expect((finished?.result as { readData: boolean }).readData).toBe(false);

    // Resending the same batch is idempotent and does not double-finish.
    const again = await checkPost(checkRequest(token, okResults));
    expect(again.status).toBe(200);
    const againBody = (await again.json()) as { processed: number; completed: string[] };
    expect(againBody.processed).toBe(0);
    expect(againBody.completed).toEqual([]);
    expect(await listPendingPeerChecksForWork(peer.id)).toHaveLength(0);
  });

  test('rejects foreign ids, mismatched keys, duplicate ids and body overflow', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const other = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const job = await startPeerVerify(configId);
    await job.done;
    const rows = await loadPeerChecksForRun(job.id);

    // Another peer's token cannot read or answer these checks.
    expect((await workGet(workRequest(other.token))).status).toBe(200);
    const foreignWork = (await (await workGet(workRequest(other.token))).json()) as {
      checks: unknown[];
    };
    expect(foreignWork.checks).toHaveLength(0);
    const foreign = await checkPost(
      checkRequest(other.token, [
        { id: rows[0]!.id, key: rows[0]!.objectKey, exists: true, size: rows[0]!.expectSize },
      ])
    );
    expect(foreign.status).toBe(200);
    expect((await foreign.json()) as unknown).toEqual({ ok: true, processed: 0, completed: [] });
    expect((await loadPeerChecksForRun(job.id))[0]!.status).toBe('pending');

    const mismatch = await checkPost(
      checkRequest(token, [
        { id: rows[0]!.id, key: 'other/key.pack', exists: true, size: 1 },
      ])
    );
    expect(mismatch.status).toBe(400);

    const dup = await checkPost(
      checkRequest(token, [
        { id: rows[0]!.id, key: rows[0]!.objectKey, exists: true, size: rows[0]!.expectSize },
        { id: rows[0]!.id, key: rows[0]!.objectKey, exists: true, size: rows[0]!.expectSize },
      ])
    );
    expect(dup.status).toBe(400);

    const big = await checkPost(
      checkRequest(token, [
        { id: rows[0]!.id, key: 'x'.repeat(2000), exists: true, size: 1 },
      ])
    );
    expect(big.status).toBe(400);
  });

  test('evaluates missing, size mismatch, hash mismatch, read error and ignored tombstones', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    const seeded = await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const packKeyPart = '/packs/';
    const indexKeyPart = '/index/';

    // Missing pack.
    let job = await startPeerVerify(configId, false);
    await job.done;
    let checkRows = await loadPeerChecksForRun(job.id);
    const packRow = checkRows.find((r) => r.objectKey.includes(packKeyPart))!;
    const packId = packRow.objectKey.split('/').pop()!.replace(/\.pack$/, '');
    await respondAllChecks(job.id, token, (row) =>
      row.id === packRow.id ? { exists: false } : undefined
    );
    let view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('problems');
    let result = view!.result as {
      issues: Array<{ code: string; object?: string }>;
      damage: {
        packs: string[];
        indexes: string[];
        manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
      };
    };
    expect(result.damage.packs).toContain(packId);
    expect(result.issues.some((i) => i.code === 'peer-pack-missing')).toBe(true);
    expect(result.damage.manifests.some((m) => m.relPath === seeded.manifestRelPath)).toBe(true);
    let hist = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(parseArtifactDamage(hist?.artifactDamage)?.missingChunks).toBeGreaterThan(0);

    // Size mismatch on index.
    job = await startPeerVerify(configId, false);
    await job.done;
    checkRows = await loadPeerChecksForRun(job.id);
    const indexRow = checkRows.find((r) => r.objectKey.includes(indexKeyPart))!;
    const indexName = indexRow.objectKey.split('/').pop()!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === indexRow.id
        ? { exists: true, size: row.expectSize + 5 }
        : undefined
    );
    view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('problems');
    result = view!.result as typeof result;
    expect(result.damage.indexes).toContain(indexName);

    // Deep hash mismatch on pack.
    job = await startPeerVerify(configId, true);
    await job.done;
    checkRows = await loadPeerChecksForRun(job.id);
    expect(checkRows.every((r) => r.hash)).toBe(true);
    const deepPack = checkRows.find((r) => r.objectKey.includes(packKeyPart))!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === deepPack.id
        ? {
            exists: true,
            size: row.expectSize,
            sha256: row.expectSha256 === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64),
          }
        : undefined
    );
    view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('problems');
    result = view!.result as typeof result;
    expect(result.damage.packs).toContain(packId);
    expect(result.issues.some((i) => i.code === 'peer-pack-corrupt')).toBe(true);
    expect(result.damage.manifests[0]?.damagedChunks).toBeGreaterThan(0);

    // Read errors: a failing disk (EIO) is damage; any other error keeps a pack
    // that was already known to be damaged.
    for (const error of ['EIO', 'EACCES']) {
      job = await startPeerVerify(configId, false);
      await job.done;
      await respondAllChecks(job.id, token, (row) =>
        row.objectKey.includes(packKeyPart)
          ? { exists: true, size: row.expectSize, error }
          : undefined
      );
      result = (await getVerifyRunView(job.id))!.result as typeof result;
      expect(result.damage.packs).toContain(packId);
    }

    // Healthy again, then a read error alone: a problem but not damage.
    job = await startPeerVerify(configId, false);
    await job.done;
    await respondAllChecks(job.id, token);
    expect((await getVerifyRunView(job.id))?.status).toBe('ok');
    job = await startPeerVerify(configId, false);
    await job.done;
    checkRows = await loadPeerChecksForRun(job.id);
    const errRow = checkRows.find((r) => r.objectKey.includes(packKeyPart))!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === errRow.id
        ? { exists: true, size: row.expectSize, error: 'EACCES' }
        : undefined
    );
    view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('problems');
    result = view!.result as typeof result;
    expect(result.issues.some((i) => i.code === 'peer-read-error')).toBe(true);
    expect(result.damage.packs).not.toContain(packId);

    // Tombstoned object while waiting is ignored.
    job = await startPeerVerify(configId, false);
    await job.done;
    checkRows = await loadPeerChecksForRun(job.id);
    const tombPack = checkRows.find((r) => r.objectKey.includes(packKeyPart))!;
    await testDb.insert(peerDeletes).values({
      id: nextId('del'),
      peerId: peer.id,
      objectKey: tombPack.objectKey,
      status: 'pending',
      createdAt: new Date(),
    });
    await respondAllChecks(job.id, token, (row) =>
      row.id === tombPack.id ? { exists: false } : undefined
    );
    view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('ok');
  });

  test('a run answered right before a crash is finished by the next sync pass', async () => {
    await makeStorageDir();
    const { peer } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const job = await startPeerVerify(configId);
    await job.done;
    for (const row of await loadPeerChecksForRun(job.id)) {
      await completePeerCheck(row.id, { exists: true, size: row.expectSize });
    }
    expect((await getVerifyRunView(job.id))?.status).toBe('waiting');
    await runPeerSyncPass();
    expect((await getVerifyRunView(job.id))?.status).toBe('ok');
    expect(await loadPeerChecksForRun(job.id)).toHaveLength(0);
  });

  test('says when files were not delivered yet instead of a plain OK', async () => {
    await makeStorageDir();
    const { peer } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    const view = await (await startPeerVerify(configId)).done;
    expect(view.status).toBe('ok');
    const issues = (view.result as { issues: Array<{ code: string; severity: string }> }).issues;
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'peer-not-delivered', severity: 'warning' })
    );
  });

  test('concurrent final check posts finish once and notify once', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const job = await startPeerVerify(configId);
    await job.done;
    const rows = await loadPeerChecksForRun(job.id);
    const body = rows.map((row) => ({
      id: row.id,
      key: row.objectKey,
      exists: true,
      size: row.expectSize,
    }));
    const [a, b] = await Promise.all([
      checkPost(checkRequest(token, body)),
      checkPost(checkRequest(token, body)),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const bodies = [
      (await a.json()) as { completed: string[] },
      (await b.json()) as { completed: string[] },
    ];
    expect(bodies.flatMap((x) => x.completed)).toEqual([job.id]);
    const view = await getVerifyRunView(job.id);
    expect(view?.status).toBe('ok');
  });

  test('MCP wait=true with a mailbox peer returns the waiting row instead of hanging', async () => {
    await makeStorageDir();
    const { peer } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const { verifyBackupOp } = await import('@/lib/mcp/operations');
    const result = (await verifyBackupOp(
      { canRemoteExec: true, canWrite: true, via: 'session' },
      configId,
      false,
      true
    )) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content[0]!.text) as {
      status: string;
      id: string;
    };
    expect(body.status).toBe('waiting');
    expect(body.id).toBeTruthy();
    const pending = await loadPeerChecksForRun(body.id);
    expect(pending).toHaveLength(3);
  });

  test('single flight counts waiting rows, cancel drops pending checks, expiry fails softly', async () => {
    await makeStorageDir();
    const { peer } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const job = await startPeerVerify(configId);
    await job.done;

    const config = await loadVerifyConfig(configId);
    const second = await startVerifyJob({
      config: config as never,
      readData: false,
      triggeredBy: 'session',
      manual: true,
    }).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(VerifyAlreadyRunningError);
    const repair = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    }).catch((e: unknown) => e);
    expect(repair).toBeInstanceOf(VerifyAlreadyRunningError);

    const cancelRes = await cancelPost(
      new NextRequest(`http://127.0.0.1/api/verifications/${job.id}/cancel`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: job.id }) }
    );
    expect(cancelRes.status).toBe(200);
    expect(((await cancelRes.json()) as { cancelled: boolean }).cancelled).toBe(true);
    const cancelled = await getVerifyRunView(job.id);
    expect(cancelled?.status).toBe('failed');
    expect(cancelled?.errorMessage).toBe('Cancelled by user');
    expect(await listPendingPeerChecksForWork(peer.id)).toHaveLength(0);

    // Expiry: waiting row older than 7 days -> failed, pending checks removed.
    const expiredId = nextId('verify-old');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await testDb.insert(verifyRuns).values({
      id: expiredId,
      configId,
      kind: 'verify',
      readData: false,
      startTime: old,
      status: 'waiting',
      result: JSON.stringify({}),
    });
    await testDb.insert(peerChecks).values({
      id: nextId('check'),
      peerId: peer.id,
      verifyRunId: expiredId,
      objectKey: 'x',
      expectSize: 1,
      expectSha256: 'a'.repeat(64),
      hash: false,
      status: 'pending',
      createdAt: old,
    });
    const expiredCount = await expireWaitingPeerChecks();
    expect(expiredCount).toBe(1);
    const expired = await getVerifyRunView(expiredId);
    expect(expired?.status).toBe('failed');
    expect(expired?.errorMessage).toMatch(/Your friend's app did not answer/);
    expect(await loadPeerChecksForRun(expiredId)).toHaveLength(0);
  });
});

describe('peer repair', () => {
  test('re-uploads a missing index/manifest from the catalog and keeps delivery state clean', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    const seeded = await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);

    // Index missing on the friend.
    let job = await startPeerVerify(configId);
    await job.done;
    let rows = await loadPeerChecksForRun(job.id);
    const indexRow = rows.find((r) => rowKind(r.objectKey) === 'index')!;
    const indexName = indexRow.objectKey.split('/').pop()!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === indexRow.id ? { exists: false } : undefined
    );
    expect((await getVerifyRunView(job.id))?.status).toBe('problems');

    const config = await loadVerifyConfig(configId);
    const repairJob = await startRepairJob({
      config: config as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.status).toBe('ok');
    const repairPayload = repairView.result as {
      repair: {
        retiredPacks: string[];
        retiredIndexes: string[];
        reuploadedIndexes: string[];
        reuploadedManifests: string[];
        skipped: Array<{ object: string; reason: string }>;
      };
      verify: { ok: boolean };
    };
    expect(repairPayload.repair.reuploadedIndexes).toEqual([indexName]);
    expect(repairPayload.verify.ok).toBe(true);
    const indexKey = indexRow.objectKey;
    expect(await stagedObjectExists(peer.id, indexKey)).toBe(true);
    const tracked = await testDb
      .select()
      .from(peerRunObjects)
      .where(
        and(
          eq(peerRunObjects.historyId, seeded.historyId),
          eq(peerRunObjects.objectKey, indexKey)
        )
      );
    expect(tracked).toHaveLength(1);
    expect(tracked[0]!.acked).toBe(false);
    const hist = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(hist?.mailboxPending).toBe(false);

    // Clear the staged repair index, then manifest missing.
    await markAllDelivered(peer.id);
    job = await startPeerVerify(configId);
    await job.done;
    rows = await loadPeerChecksForRun(job.id);
    const manifestRow = rows.find((r) => rowKind(r.objectKey) === 'manifest')!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === manifestRow.id ? { exists: false } : undefined
    );
    expect((await getVerifyRunView(job.id))?.status).toBe('problems');
    const repairJob2 = await startRepairJob({
      config: (await loadVerifyConfig(configId)) as never,
      triggeredBy: 'session',
    });
    const repairView2 = await repairJob2.done;
    expect(repairView2.status).toBe('ok');
    const payload2 = repairView2.result as typeof repairPayload;
    expect(payload2.repair.reuploadedManifests).toEqual([seeded.manifestRelPath]);
    expect(await stagedObjectExists(peer.id, manifestRow.objectKey)).toBe(true);
    const hist2 = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(hist2?.mailboxPending).toBe(false);
  });

  test('retires a damaged/missing pack, syncs damage, and the next landing re-uploads chunks (restores old + new)', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    const seeded = await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);
    const catalogIndexNames = await fs.readdir(peerDedupIndexDir(peer.id, 'backups/demo'));
    const indexName = catalogIndexNames.find((name) => name.endsWith('.idx'))!;

    const job = await startPeerVerify(configId);
    await job.done;
    const rows = await loadPeerChecksForRun(job.id);
    const packRow = rows.find((r) => rowKind(r.objectKey) === 'pack')!;
    const packId = packRow.objectKey.split('/').pop()!.replace(/\.pack$/, '');
    await respondAllChecks(job.id, token, (row) =>
      row.id === packRow.id ? { exists: false } : undefined
    );
    expect((await getVerifyRunView(job.id))?.status).toBe('problems');

    const repairJob = await startRepairJob({
      config: (await loadVerifyConfig(configId)) as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.status).toBe('problems');
    const repairPayload = repairView.result as {
      repair: {
        retiredPacks: string[];
        retiredIndexes: string[];
        lostChunks: number;
        reuploadedIndexes: string[];
        skipped: Array<{ object: string; reason: string }>;
      };
      verify: {
        ok: boolean;
        issues: Array<{ code: string }>;
        damage: { manifests: Array<{ relPath: string; missingChunks: number }> };
      };
    };
    expect(repairPayload.repair.retiredPacks).toContain(packId);
    expect(repairPayload.repair.retiredIndexes).toContain(indexName);
    expect(repairPayload.repair.lostChunks).toBeGreaterThan(0);
    expect(repairPayload.verify.ok).toBe(false);
    expect(repairPayload.verify.issues.some((i) => i.code === 'chunk-missing')).toBe(true);

    // Catalog index removed. Nothing is deleted on the friend: a missing pack
    // may only be on a disk that is not mounted right now.
    await expect(
      readCatalogIndex(peer.id, 'backups/demo', indexName)
    ).rejects.toThrow();
    const deletes = await testDb
      .select()
      .from(peerDeletes)
      .where(eq(peerDeletes.peerId, peer.id));
    expect(deletes).toHaveLength(0);

    // History run is marked damaged until a backup re-uploads the chunks.
    const damagedRow = await testDb.query.backupHistory.findFirst({
      where: eq(backupHistory.id, seeded.historyId),
    });
    expect(parseArtifactDamage(damagedRow?.artifactDamage)?.missingChunks).toBeGreaterThan(0);

    // Next landing cannot reuse the retired pack: it uploads the chunks again.
    const sourceFile2 = path.join(root, `src-next-${seeded.historyId}.gz`);
    await fs.writeFile(sourceFile2, seeded.gz);
    const store = createPeerChunkStore({
      peer,
      base: 'backups/demo',
      historyId: seeded.historyId,
      configId,
    });
    const nextManifestRel = 'v2/app.tar.gz.chunks.json';
    const landed2 = await landChunkedArtifact({
      localFilePath: sourceFile2,
      archiveName: 'app.tar.gz',
      store,
      manifestRelPath: nextManifestRel,
      encryption: null,
    });
    expect(landed2.stats.packsWritten).toBeGreaterThanOrEqual(1);
    expect(landed2.stats.newChunks).toBe(landed2.stats.uniqueChunks);

    // Both the old and new manifests materialize byte-for-byte from the catalog.
    const outOld = await fs.mkdtemp(path.join(root, 'out-old-'));
    const outNew = await fs.mkdtemp(path.join(root, 'out-new-'));
    const oldMat = await materializeChunkedArtifact({
      store,
      manifestRelPath: seeded.manifestRelPath,
      outputDir: outOld,
    });
    const newMat = await materializeChunkedArtifact({
      store,
      manifestRelPath: nextManifestRel,
      outputDir: outNew,
    });
    expect(await fs.readFile(oldMat.localPath)).toEqual(seeded.gz);
    expect(await fs.readFile(newMat.localPath)).toEqual(seeded.gz);
  });

  test('an open recall skips a damaged pack and keeps its damage visible', async () => {
    await makeStorageDir();
    const { peer, token } = await insertPeer();
    const configId = await insertPeerConfig(peer.id);
    await seedPeerBackup({ configId, peer, base: 'backups/demo' });
    await markAllDelivered(peer.id);

    const job = await startPeerVerify(configId);
    await job.done;
    const rows = await loadPeerChecksForRun(job.id);
    const packRow = rows.find((r) => rowKind(r.objectKey) === 'pack')!;
    const packId = packRow.objectKey.split('/').pop()!.replace(/\.pack$/, '');
    const indexName = (await fs.readdir(peerDedupIndexDir(peer.id, 'backups/demo'))).find(
      (name) => name.endsWith('.idx')
    )!;
    await respondAllChecks(job.id, token, (row) =>
      row.id === packRow.id ? { exists: false } : undefined
    );
    await testDb.insert(peerRecalls).values({
      id: nextId('recall'),
      peerId: peer.id,
      objectKey: packRow.objectKey,
      historyId: null,
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    });
    const repairJob = await startRepairJob({
      config: (await loadVerifyConfig(configId)) as never,
      triggeredBy: 'session',
    });
    const repairView = await repairJob.done;
    expect(repairView.status).toBe('problems');
    const payload = repairView.result as {
      repair: {
        retiredPacks: string[];
        skipped: Array<{ object: string; reason: string }>;
      };
      verify: { ok: boolean; damage: { packs: string[] } };
    };
    expect(payload.repair.retiredPacks).toEqual([]);
    expect(payload.repair.skipped.some((s) => s.object === packId && /recall/i.test(s.reason))).toBe(true);
    expect(payload.verify.ok).toBe(false);
    expect(payload.verify.damage.packs).toContain(packId);
    // Catalog index stays, no delete queued.
    expect(await readCatalogIndex(peer.id, 'backups/demo', indexName)).toBeTruthy();
    const deletes = await testDb
      .select()
      .from(peerDeletes)
      .where(eq(peerDeletes.peerId, peer.id));
    expect(deletes).toHaveLength(0);
  });
});
