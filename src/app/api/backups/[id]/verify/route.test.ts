import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { eq } from 'drizzle-orm';

process.env.NEXT_RUNTIME = 'nodejs';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-route-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });

mock.module('@/lib/db', () => ({ db: testDb }));
const { runMigration } = await import('@/lib/db/migrate');
const { landChunkedArtifact } = await import('@/lib/dedup/land');
const { chunkManifestName } = await import('@/lib/dedup/manifest');
const { createLocalChunkStore } = await import('@/lib/dedup/store');
const { GET } = await import('./route');
const { backupConfigs, backupHistory } = schema;
const { NextRequest } = await import('next/server');

let destinationDir: string;

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  destinationDir = await fs.mkdtemp(path.join(dir, 'dest-'));
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function seedBackup() {
  const configId = `cfg-${Math.random().toString(36).slice(2, 8)}`;
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `Verify ${configId}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/www',
    destinationKind: 'local',
    destinationPath: destinationDir,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
  });
  const store = createLocalChunkStore({ baseDir: destinationDir });
  const data = Buffer.from('verify route test payload '.repeat(40_000));
  const gzPath = path.join(dir, `${configId}.sql.gz`);
  await fs.writeFile(gzPath, gzipSync(data, { level: 6 }));
  const landed = await landChunkedArtifact({
    localFilePath: gzPath,
    archiveName: 'db.sql.gz',
    store,
    manifestRelPath: chunkManifestName('db.sql.gz'),
    encryption: null,
  });
  await testDb.insert(backupHistory).values({
    id: `hist-${configId}`,
    configId,
    startTime: new Date(),
    endTime: new Date(),
    status: 'success',
    artifactPath: path.join(destinationDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
    configSnapshot: JSON.stringify({ enableDedup: true }),
  });
  return { configId, store };
}

function verifyRequest(id: string, query = '') {
  return new NextRequest(`http://localhost/api/backups/${id}/verify${query}`);
}

describe('GET /api/backups/:id/verify', () => {
  test('verifies a healthy local dedup store and detects corruption with readData=1', async () => {
    const { configId, store } = await seedBackup();

    const quick = await GET(verifyRequest(configId), {
      params: Promise.resolve({ id: configId }),
    });
    expect(quick.status).toBe(200);
    const quickBody = (await quick.json()) as {
      supported: boolean;
      expectedManifests: number;
      result: { ok: boolean; manifests: { count: number } };
    };
    expect(quickBody.supported).toBe(true);
    expect(quickBody.expectedManifests).toBe(1);
    expect(quickBody.result.ok).toBe(true);
    expect(quickBody.result.manifests.count).toBe(1);

    const [pack] = await store.listPacks();
    const packPath = path.join(
      destinationDir,
      '.lazybackup-chunks',
      'packs',
      `${pack!.name}.pack`
    );
    const bytes = await fs.readFile(packPath);
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await fs.writeFile(packPath, bytes);

    const quickAfter = await GET(verifyRequest(configId), {
      params: Promise.resolve({ id: configId }),
    });
    expect(quickAfter.status).toBe(200);
    expect(((await quickAfter.json()) as { result: { ok: boolean } }).result.ok).toBe(true);

    const deep = await GET(verifyRequest(configId, '?readData=1'), {
      params: Promise.resolve({ id: configId }),
    });
    expect(deep.status).toBe(200);
    const deepBody = (await deep.json()) as {
      readData: boolean;
      result: { ok: boolean; errorCount: number; issues: Array<{ code: string }> };
    };
    expect(deepBody.readData).toBe(true);
    expect(deepBody.result.ok).toBe(false);
    expect(deepBody.result.errorCount).toBeGreaterThan(0);
    expect(deepBody.result.issues.some((issue) => issue.code === 'pack-corrupt')).toBe(true);
  });

  test('reports a manifest hash mismatch against the run history', async () => {
    const { configId } = await seedBackup();
    await testDb
      .update(backupHistory)
      .set({ artifactSha256: '0'.repeat(64) })
      .where(eq(backupHistory.configId, configId));
    const response = await GET(verifyRequest(configId), {
      params: Promise.resolve({ id: configId }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      result: { ok: boolean; issues: Array<{ code: string }> };
    };
    expect(body.result.ok).toBe(false);
    expect(
      body.result.issues.some((issue) => issue.code === 'manifest-hash-mismatch')
    ).toBe(true);
  });

  test('does not report ok when all dedup history moved outside the destination', async () => {
    const { configId } = await seedBackup();
    const newDestination = await fs.mkdtemp(path.join(dir, 'empty-'));
    await testDb
      .update(backupConfigs)
      .set({ destinationPath: newDestination })
      .where(eq(backupConfigs.id, configId));
    const response = await GET(verifyRequest(configId), {
      params: Promise.resolve({ id: configId }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      supported: boolean;
      reason?: string;
      ignoredHistoryRuns: number;
      result: unknown;
    };
    expect(body.supported).toBe(false);
    expect(body.ignoredHistoryRuns).toBe(1);
    expect(body.reason).toMatch(/none of their artifacts are under the current destination/i);
    expect(body.result).toBeNull();
  });

  test('reports unsupported for a backup without dedup and validates query params', async () => {
    const configId = `cfg-${Math.random().toString(36).slice(2, 8)}`;
    await testDb.insert(backupConfigs).values({
      id: configId,
      name: `Plain ${configId}`,
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: '/srv/www',
      destinationKind: 'local',
      destinationPath: destinationDir,
      schedule: '0 2 * * *',
      enabled: true,
      enableDedup: false,
    });
    const plain = await GET(verifyRequest(configId), {
      params: Promise.resolve({ id: configId }),
    });
    expect(plain.status).toBe(200);
    const plainBody = (await plain.json()) as { supported: boolean; reason?: string };
    expect(plainBody.supported).toBe(false);
    expect(plainBody.reason).toMatch(/does not use deduplicated storage/i);

    const badParam = await GET(verifyRequest(configId, '?readData=maybe'), {
      params: Promise.resolve({ id: configId }),
    });
    expect(badParam.status).toBe(400);

    const missing = await GET(verifyRequest('nope'), {
      params: Promise.resolve({ id: 'nope' }),
    });
    expect(missing.status).toBe(404);
  });
});
