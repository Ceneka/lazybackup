import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

const realDb = { ...(await import('@/lib/db')) };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-keys-in-use-'));
const url = `file:${path.join(dir, 'data.db')}`;
const client = createClient({ url });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
await runMigration({ database: testDb as never, databaseUrl: url });
// Fresh copies: other test files may have loaded these with another database.
const inUsePath = './keys-in-use?keys-in-use-test';
const keysPath = './keys?keys-in-use-test';
const { backupsNeedingKeys } = (await import(inUsePath)) as typeof import('./keys-in-use');
const keys = (await import(keysPath)) as typeof import('./keys');

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const day = (n: number) => new Date(Date.UTC(2026, 0, n));

async function addConfig(id: string, enableEncryption = false, sourceType = 'path') {
  await testDb.insert(schema.backupConfigs).values({
    id,
    name: `Backup ${id}`,
    sourcePath: '/s',
    destinationPath: `/d/${id}`,
    schedule: '0 3 * * *',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: sourceType as 'path',
    enableEncryption,
  });
}

async function addRun(
  id: string,
  configId: string,
  startTime: Date,
  extra: Partial<typeof schema.backupHistory.$inferInsert> = {}
) {
  await testDb.insert(schema.backupHistory).values({
    id,
    configId,
    startTime,
    status: 'success',
    artifactPath: `/d/${configId}/x.tar.gz.age`,
    ...extra,
  });
}

async function addKey(id: string, status: 'active' | 'retired', updatedAt: Date) {
  await testDb.insert(schema.ageKeys).values({
    id,
    label: id,
    identity: `AGE-SECRET-KEY-${id}`,
    recipient: `age1${id}`,
    status,
    createdAt: day(1),
    updatedAt,
  });
}

beforeEach(async () => {
  await testDb.delete(schema.backupConfigs);
  await testDb.delete(schema.backupHistory);
  await testDb.delete(schema.ageKeys);
});

describe('vault keys needed by stored runs', () => {
  test('the only key is kept while encrypted runs exist, even with encryption off', async () => {
    await addConfig('a');
    await addRun('h1', 'a', day(5));
    await addKey('k1', 'active', day(1));

    expect(await keys.encryptionInUse()).toBe(true);
    expect((await keys.getEncryptionKeyStatus()).needsExportAck).toBe(true);
    await expect(keys.deleteAgeKey('k1')).rejects.toThrow(/Backup a \(1 run\)/);
    await expect(keys.clearEncryptionKeys()).rejects.toThrow(/Backup a/);

    await keys.deleteAgeKey('k1', { force: true });
    expect(await keys.listAgeKeys()).toEqual([]);
  });

  test('a retired key is needed only by what was uploaded before it was retired', async () => {
    await addConfig('old');
    await addConfig('new');
    await addConfig('reused');
    await addRun('h1', 'old', day(5));
    await addRun('h2', 'old', day(6));
    await addRun('h3', 'new', day(20));
    // Unchanged source: the stored object is still the one from day 9.
    await addRun('h4', 'reused', day(12), { uploadSkipped: true, artifactUploadedAt: day(9) });
    await addKey('retired', 'retired', day(10));
    await addKey('active', 'active', day(10));

    const needed = await backupsNeedingKeys({ status: 'retired', updatedAt: day(10) });
    expect(needed.map((b) => [b.name, b.runs])).toEqual([
      ['Backup old', 2],
      ['Backup reused', 1],
    ]);
    expect(needed[0]!.latestRun).toBe(day(6).toISOString());
    await expect(keys.deleteAgeKey('retired')).rejects.toThrow(/Backup old \(2 runs\)/);

    await testDb.update(schema.backupHistory).set({ artifactRemoved: true });
    await keys.deleteAgeKey('retired');
    expect((await keys.listAgeKeys()).map((k) => k.id)).toEqual(['active']);
  });

  test('recognizes encrypted dedup and Bro runs and ignores the rest', async () => {
    await addConfig('dedup');
    await addConfig('bro');
    await addConfig('plain');
    await addConfig('instance', false, 'lazybackup_instance');
    await addRun('h1', 'dedup', day(5), {
      artifactPath: '/d/dedup/x.tar.gz.chunks.json',
      configSnapshot: JSON.stringify({ enableEncryption: true, enableDedup: true }),
    });
    await addRun('h2', 'bro', day(5), { artifactPath: 'peer://p/x.tar.gz.chunks.json' });
    await addRun('h3', 'plain', day(5), { artifactPath: '/d/x.tar.gz', configSnapshot: 'not json' });
    await addRun('h4', 'instance', day(5));
    await addRun('h5', 'plain', day(6), { status: 'failed' });
    expect((await backupsNeedingKeys()).map((b) => b.configId).sort()).toEqual(['bro', 'dedup']);
  });
});
