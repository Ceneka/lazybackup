import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';

const realDbCopy = { ...realDb };
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-gc-skips-'));
const dbPath = path.join(dir, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));
const bust = `gc-skips=${Date.now()}`;
const { runMigration } = await import(`../db/migrate.ts?${bust}`);
const skips = await import(`./chunk-gc-skips.ts?${bust}`);
const realSkips = { ...(await import('./chunk-gc-skips')) };
mock.module('./chunk-gc-skips', () => skips);
const { applyDestinationRetention } = await import(`./retention-apply.ts?${bust}`);

beforeAll(async () => {
  await runMigration();
});
beforeEach(async () => {
  await testDb.delete(schema.settings);
});
afterAll(async () => {
  mock.module('@/lib/db', () => realDbCopy);
  mock.module('./chunk-gc-skips', () => realSkips);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(dir, { recursive: true, force: true });
});

test('counts consecutive skips per backup and forgets them when GC runs', async () => {
  const day = (n: number) => new Date(Date.UTC(2026, 7, n));
  await skips.recordChunkGcOutcome('a', 'unreadable folder', day(1));
  await Promise.all([
    skips.recordChunkGcOutcome('a', 'unreadable\n folder', day(2)),
    skips.recordChunkGcOutcome('b', 'other', day(2)),
  ]);
  expect(await skips.loadChunkGcSkips()).toEqual({
    a: { count: 2, since: day(1).toISOString(), reason: 'unreadable folder' },
    b: { count: 1, since: day(2).toISOString(), reason: 'other' },
  });
  expect(await skips.recordChunkGcOutcome('a', null)).toBeNull();
  expect(Object.keys(await skips.loadChunkGcSkips())).toEqual(['b']);
});

test('the run log says so from the second skipped run on', async () => {
  const destination = path.join(dir, 'dest');
  const folder = path.join(destination, 'v1');
  await fs.mkdir(folder, { recursive: true });
  // A manifest GC cannot read: it must not delete anything.
  await fs.writeFile(path.join(folder, 'a.tar.gz.chunks.json'), 'not json');
  await fs.mkdir(path.join(destination, '.lazybackup-chunks', 'packs'), { recursive: true });
  const run = () =>
    applyDestinationRetention({
      config: {
        id: 'cfg-gc',
        destinationKind: 'local',
        destinationPath: destination,
        enableDedup: true,
        enableVersioning: false,
        enableFileRetention: false,
        destinationServer: null,
        destinationPeer: null,
      },
      localDestination: destination,
      artifactPath: path.join(folder, 'a.tar.gz.chunks.json'),
    });

  const first = (await run()).fileRetentionLog;
  expect(first).toContain('Chunk GC');
  expect(first).not.toContain('skipped on the last');
  expect((await run()).fileRetentionLog).toContain('skipped on the last 2 runs');

  await fs.rm(path.join(folder, 'a.tar.gz.chunks.json'));
  expect((await run()).fileRetentionLog).not.toContain('skipped on the last');
  expect(await skips.loadChunkGcSkips()).toEqual({});
});
