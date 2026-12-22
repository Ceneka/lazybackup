import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-route-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}`, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const realAuth = { ...(await import('@/lib/auth')) };
type AuthMode = 'session' | 'read_only' | 'none';
let authMode: AuthMode = 'session';
function authResolution() {
  if (authMode === 'none') return { authorized: false, via: 'none' as const };
  if (authMode === 'read_only') {
    return {
      authorized: true,
      via: 'bearer' as const,
      apiToken: { id: 'tok-read', name: 'reader', permissions: ['read_only'] },
    };
  }
  return { authorized: true, via: 'session' as const };
}
mock.module('@/lib/auth', () => ({
  ...realAuth,
  resolvePermissionAuth: async () => authResolution(),
  isAuthorized: async () => authMode !== 'none',
}));

const { runMigration } = await import('@/lib/db/migrate');
const { landChunkedArtifact, createLocalChunkStore, chunkManifestName } = await import(
  '@/lib/dedup'
);
const { GET: getVerify, POST: postVerify } = await import('./route');
const { POST: postRepair } = await import('../repair/route');
const { GET: getVerification } = await import('@/app/api/verifications/[id]/route');
const { POST: postCancel } = await import('@/app/api/verifications/[id]/cancel/route');
const { resetVerifyJobsForTests } = await import('@/lib/backup/verify-runs');
const { backupConfigs, backupHistory, verifyRuns } = schema;

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  authMode = 'session';
  resetVerifyJobsForTests();
  await testDb.delete(verifyRuns);
  await testDb.delete(backupHistory);
  await testDb.delete(backupConfigs);
});

afterEach(() => {
  resetVerifyJobsForTests();
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  const freshAuth = await import(`@/lib/auth/index.ts?real=${Date.now()}`);
  mock.module('@/lib/auth', () => freshAuth);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

let seq = 0;
function nextId(prefix: string) {
  seq += 1;
  return `${prefix}-${seq}`;
}

function jsonRequest(url: string, body: unknown, method = 'POST') {
  return new NextRequest(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function seedBackup(options: { enableDedup?: boolean; corruptPack?: boolean } = {}) {
  const configId = nextId('cfg');
  const destinationDir = await fs.mkdtemp(path.join(dir, 'dest-'));
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `Verify ${configId}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(dir, 'src'),
    destinationKind: 'local',
    destinationPath: destinationDir,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: options.enableDedup ?? true,
  });
  if (options.enableDedup === false) {
    return { configId, destinationDir, historyId: '' };
  }
  const store = createLocalChunkStore({ baseDir: destinationDir });
  const sourceFile = path.join(dir, `${configId}.gz`);
  await fs.writeFile(
    sourceFile,
    gzipSync(Buffer.from('verify route test payload '.repeat(20_000)))
  );
  const landed = await landChunkedArtifact({
    localFilePath: sourceFile,
    archiveName: 'db.sql.gz',
    store,
    manifestRelPath: chunkManifestName('db.sql.gz'),
    encryption: null,
  });
  const historyId = nextId('hist');
  await testDb.insert(backupHistory).values({
    id: historyId,
    configId,
    startTime: new Date(),
    endTime: new Date(),
    status: 'success',
    artifactPath: path.join(destinationDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
    configSnapshot: JSON.stringify({ enableDedup: true }),
  });
  if (options.corruptPack) {
    const packs = await store.listPacks();
    const pack = packs[0]!;
    const packPath = path.join(
      destinationDir,
      '.lazybackup-chunks',
      'packs',
      `${pack.name}.pack`
    );
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0x01;
    await fs.writeFile(packPath, bytes);
  }
  return { configId, destinationDir, historyId };
}

async function waitForStatus(id: string, until = 10000) {
  const deadline = Date.now() + until;
  for (;;) {
    const response = await getVerification(
      new NextRequest(`http://localhost/api/verifications/${id}`),
      { params: Promise.resolve({ id }) }
    );
    if (response.status !== 200) throw new Error(`GET verification ${response.status}`);
    const body = (await response.json()) as { status: string };
    if (body.status !== 'running' && body.status !== 'waiting') return body;
    if (Date.now() > deadline) throw new Error('timed out waiting for verification');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('GET/POST /api/backups/:id/verify', () => {
  test('starts quick/deep jobs and returns the summary shape', async () => {
    const { configId } = await seedBackup();

    const started = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, {}),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(started.status).toBe(202);
    const startedBody = (await started.json()) as { verifyId: string; status: string };
    expect(startedBody.status).toBe('running');
    expect(startedBody.verifyId).toBeTruthy();
    const quick = await waitForStatus(startedBody.verifyId);
    expect(quick.status).toBe('ok');

    const waited = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, {
        readData: true,
        wait: true,
      }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(waited.status).toBe(200);
    const waitedBody = (await waited.json()) as {
      id: string;
      status: string;
      readData: boolean;
      result: { ok: boolean; damage: { packs: unknown[] } };
      logOutput: string;
    };
    expect(waitedBody.status).toBe('ok');
    expect(waitedBody.readData).toBe(true);
    expect(waitedBody.result.ok).toBe(true);
    expect(waitedBody.result.damage.packs).toEqual([]);
    expect(typeof waitedBody.logOutput).toBe('string');

    const summaryResponse = await getVerify(
      new NextRequest(`http://localhost/api/backups/${configId}/verify`),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(summaryResponse.status).toBe(200);
    const summary = (await summaryResponse.json()) as {
      runs: Array<Record<string, unknown>>;
      running: unknown;
      lastOk: string | null;
      lastDeepOk: string | null;
    };
    expect(summary.runs).toHaveLength(2);
    expect(summary.running).toBeNull();
    expect(summary.lastOk).toBeTruthy();
    expect(summary.lastDeepOk).toBeTruthy();
    expect('logOutput' in summary.runs[0]!).toBe(false);
    const damage = (summary.runs[0]!.result as { damage: { packs: unknown[]; manifests: unknown[] } })
      .damage;
    expect(damage.packs).toEqual([]);
    expect(damage.manifests).toEqual([]);
  });

  test('400 without dedup, 404 missing backup, 400 invalid body, 401 unauthorized', async () => {
    const { configId: plainId } = await seedBackup({ enableDedup: false });
    const noDedup = await postVerify(
      jsonRequest(`http://localhost/api/backups/${plainId}/verify`, { wait: true }),
      { params: Promise.resolve({ id: plainId }) }
    );
    expect(noDedup.status).toBe(400);
    expect((await noDedup.json()) as { error: string }).toMatchObject({
      error: expect.stringMatching(/does not use deduplicated storage/i),
    });

    const missing = await postVerify(
      jsonRequest('http://localhost/api/backups/nope/verify', {}),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missing.status).toBe(404);
    const missingGet = await getVerify(
      new NextRequest('http://localhost/api/backups/nope/verify'),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missingGet.status).toBe(404);

    const badBody = await postVerify(
      jsonRequest('http://localhost/api/backups/nope/verify', { readData: 'yes' }),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(badBody.status).toBe(400);

    authMode = 'none';
    const unauthorized = await postVerify(
      jsonRequest(`http://localhost/api/backups/${plainId}/verify`, {}),
      { params: Promise.resolve({ id: plainId }) }
    );
    expect(unauthorized.status).toBe(401);
    const unauthorizedGet = await getVerification(
      new NextRequest('http://localhost/api/verifications/x'),
      { params: Promise.resolve({ id: 'x' }) }
    );
    expect(unauthorizedGet.status).toBe(401);
  });

  test('read_only tokens may run quick checks but not deep checks or repairs', async () => {
    const { configId } = await seedBackup();
    authMode = 'read_only';

    const quick = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, { wait: true }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(quick.status).toBe(200);
    expect(((await quick.json()) as { status: string }).status).toBe('ok');

    const deep = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, {
        readData: true,
      }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(deep.status).toBe(403);
    expect(((await deep.json()) as { error: string }).error).toMatch(/read_only/);

    const repair = await postRepair(
      jsonRequest(`http://localhost/api/backups/${configId}/repair`, { confirm: true }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(repair.status).toBe(403);
    expect(((await repair.json()) as { error: string }).error).toMatch(/read_only/);
  });

  test('a manual verify is refused 409 while a backup of the config runs', async () => {
    const { configId } = await seedBackup();
    await testDb.insert(backupHistory).values({
      id: nextId('running'),
      configId,
      startTime: new Date(),
      status: 'running',
    });
    const response = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, {}),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toMatch(/backup/i);
  });
});

describe('POST /api/backups/:id/repair', () => {
  test('requires confirm, refuses without repairable damage, then repairs a damaged store', async () => {
    const { configId } = await seedBackup({ corruptPack: true });
    const noConfirm = await postRepair(
      jsonRequest(`http://localhost/api/backups/${configId}/repair`, {}),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(noConfirm.status).toBe(400);

    const missing = await postRepair(
      jsonRequest('http://localhost/api/backups/nope/repair', { confirm: true }),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missing.status).toBe(404);

    const noVerify = await postRepair(
      jsonRequest(`http://localhost/api/backups/${configId}/repair`, { confirm: true }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(noVerify.status).toBe(409);

    const deep = await postVerify(
      jsonRequest(`http://localhost/api/backups/${configId}/verify`, {
        readData: true,
        wait: true,
      }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(((await deep.json()) as { status: string }).status).toBe('problems');

    const repair = await postRepair(
      jsonRequest(`http://localhost/api/backups/${configId}/repair`, { confirm: true }),
      { params: Promise.resolve({ id: configId }) }
    );
    expect(repair.status).toBe(202);
    const repairBody = (await repair.json()) as { verifyId: string };
    const finished = (await waitForStatus(repairBody.verifyId)) as {
      status: string;
      kind: string;
      result: { repair: unknown; verify: unknown };
    };
    expect(finished.kind).toBe('repair');
    expect(['ok', 'problems']).toContain(finished.status);
    expect(finished.result.repair).toBeDefined();
    expect(finished.result.verify).toBeDefined();
  });
});

describe('GET /api/verifications/:id and cancel', () => {
  test('serves full rows, a waiting row in the running summary, and 404s', async () => {
    const { configId } = await seedBackup();
    const waitingId = nextId('verify-wait');
    await testDb.insert(verifyRuns).values({
      id: waitingId,
      configId,
      kind: 'verify',
      readData: false,
      startTime: new Date(),
      status: 'waiting',
      triggeredBy: 'session',
    });
    const summary = await getVerify(
      new NextRequest(`http://localhost/api/backups/${configId}/verify`),
      { params: Promise.resolve({ id: configId }) }
    );
    const summaryBody = (await summary.json()) as {
      running: { id: string; status: string } | null;
    };
    expect(summaryBody.running?.id).toBe(waitingId);
    expect(summaryBody.running?.status).toBe('waiting');

    const full = await getVerification(
      new NextRequest(`http://localhost/api/verifications/${waitingId}`),
      { params: Promise.resolve({ id: waitingId }) }
    );
    expect(full.status).toBe(200);
    const fullBody = (await full.json()) as { id: string; status: string; progress: unknown };
    expect(fullBody.id).toBe(waitingId);
    expect(fullBody.status).toBe('waiting');
    expect(fullBody.progress).toBeNull();

    const missing = await getVerification(
      new NextRequest('http://localhost/api/verifications/nope'),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missing.status).toBe(404);
  });

  test('cancel returns 200/404/409 like restores and finishes waiting rows', async () => {
    const { configId } = await seedBackup();
    const waitingId = nextId('verify-wait');
    await testDb.insert(verifyRuns).values([
      {
        id: waitingId,
        configId,
        kind: 'verify',
        readData: false,
        startTime: new Date(),
        status: 'waiting',
      },
      {
        id: 'finished-run',
        configId,
        kind: 'verify',
        readData: false,
        startTime: new Date(),
        endTime: new Date(),
        status: 'ok',
      },
      {
        id: 'orphan-running',
        configId,
        kind: 'verify',
        readData: false,
        startTime: new Date(),
        status: 'running',
      },
    ]);
    const waitingCancel = await postCancel(
      new NextRequest(`http://localhost/api/verifications/${waitingId}/cancel`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: waitingId }) }
    );
    expect(waitingCancel.status).toBe(200);
    expect(await waitingCancel.json()).toEqual({ cancelled: true });
    const row = await testDb.query.verifyRuns.findFirst({
      where: eq(verifyRuns.id, waitingId),
    });
    expect(row?.status).toBe('failed');
    expect(row?.errorMessage).toBe('Cancelled by user');

    const finishedCancel = await postCancel(
      new NextRequest('http://localhost/api/verifications/finished-run/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'finished-run' }) }
    );
    expect(finishedCancel.status).toBe(409);

    const missingCancel = await postCancel(
      new NextRequest('http://localhost/api/verifications/nope/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'nope' }) }
    );
    expect(missingCancel.status).toBe(404);

    const orphanCancel = await postCancel(
      new NextRequest('http://localhost/api/verifications/orphan-running/cancel', {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: 'orphan-running' }) }
    );
    expect(orphanCancel.status).toBe(404);
  });
});
