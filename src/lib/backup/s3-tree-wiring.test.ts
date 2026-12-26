/** Plain S3 trees through executeBackup, restore, linked copies and restore tests. */
import { afterAll, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as dbSchema from '@/lib/db/schema';
import { startFakeS3 } from '@/lib/s3/testing/fake-s3';

// SQLite and rsync on a loaded disk can exceed the 5 s default.
setDefaultTimeout(30_000);

process.env.NEXT_RUNTIME = 'nodejs';

const ENV = [
  'DATABASE_URL',
  'BACKUP_STORAGE_PATH',
  'ALLOW_ARBITRARY_LOCAL_PATHS',
  'ALLOW_PRIVATE_S3_ENDPOINTS',
] as const;
const previousEnv = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-s3-tree-wiring-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot);
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true';
process.env.ALLOW_PRIVATE_S3_ENDPOINTS = 'true';

const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
const s3 = startFakeS3();
afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
  await s3.stop();
  for (const key of ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  await fs.rm(root, { recursive: true, force: true });
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { backupConfigs, backupHistory, s3Profiles } = dbSchema;
const { createBackupHistoryEntry } = await import('./history');
const { executeBackup, executeLinkedCopy, restorePathBackup } = await import('./index');
const { testS3PathTree } = await import('./restore-test/tree');
import type { BackupConfigWithEndpoints } from './index';

const { allowPrivateEndpoint: _allow, ...profileFields } = s3.profile;
await db.insert(s3Profiles).values({ id: 'p1', name: 'fake', ...profileFields });
const profile = (await db.query.s3Profiles.findFirst())!;

let seq = 0;
let src: string;
beforeEach(async () => {
  seq += 1;
  s3.objects.clear();
  src = path.join(root, `src-${seq}`);
  await fs.mkdir(src);
});

async function makeConfig(overrides: Partial<BackupConfigWithEndpoints> = {}) {
  const config = {
    id: `cfg-${seq}-${Math.random().toString(36).slice(2)}`,
    name: 'S3 tree',
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: src,
    destinationKind: 's3',
    destinationS3ProfileId: 'p1',
    destinationPath: 'www',
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    enableVersioning: false,
    enableFileRetention: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: profile,
    destinationPeer: null,
    sourceGitRepo: null,
    ...overrides,
  } as BackupConfigWithEndpoints;
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: config.sourcePath,
    destinationKind: config.destinationKind,
    destinationS3ProfileId: config.destinationKind === 's3' ? 'p1' : null,
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
  });
  return config;
}

const readHistory = async (id: string) =>
  (await db.query.backupHistory.findFirst({ where: (row, { eq }) => eq(row.id, id) }))!;

async function run(config: BackupConfigWithEndpoints) {
  const entry = await createBackupHistoryEntry(config.id);
  await executeBackup(config, entry!.id);
  return readHistory(entry!.id);
}

const restore = (id: string, targetPath: string, includePaths?: string[]) =>
  restorePathBackup(id, {
    confirm: true,
    targetPath,
    allowRetarget: true,
    ...(includePaths ? { includePaths } : {}),
  });

const mode = async (file: string) => ((await fs.stat(file)).mode & 0o777).toString(8);

describe('plain S3 tree', () => {
  test('restores the files of the run and records how many there were', async () => {
    await fs.writeFile(path.join(src, 'a.txt'), 'aa');
    await fs.writeFile(path.join(src, 'gone.txt'), 'old secret');
    const config = await makeConfig();
    await run(config);
    await fs.rm(path.join(src, 'gone.txt'));
    const second = await run(config);

    expect(second).toMatchObject({ fileCount: 1, totalSize: 2 });
    expect(second.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    const target = path.join(root, `out-${seq}`);
    const { log } = await restore(second.id, target);
    expect(await fs.readdir(target)).toEqual(['a.txt']);
    expect(log).toContain('S3 trees hold no permissions');
    expect(s3.objects.has('www/gone.txt')).toBe(true);
  });

  test('a single-file source records its list, so older objects are not part of the run', async () => {
    await fs.writeFile(path.join(src, 'app.conf'), 'v1');
    s3.objects.set('www/older', Buffer.from('older'));
    const file = path.join(src, 'app.conf');
    const row = await run(await makeConfig({ sourcePath: file, excludePatterns: '*.conf' }));
    expect(row).toMatchObject({ status: 'success', fileCount: 1, totalSize: 2 });
    expect(row.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
    const checked = await testS3PathTree({
      artifactPath: row.artifactPath!,
      destinationS3Profile: profile,
      manifestSha256: row.artifactSha256,
      expectedFileCount: row.fileCount,
      expectedTotalSize: row.totalSize,
      logOutput: row.logOutput,
    });
    expect(checked.files).toBe(1);
    await fs.writeFile(file, 'v2');
    await restore(row.id, file);
    expect(await fs.readFile(file, 'utf8')).toBe('v1');
  });

  test('the restore test reads the same files and notices a missing one', async () => {
    await fs.writeFile(path.join(src, 'a.txt'), 'aa');
    await fs.writeFile(path.join(src, 'b.txt'), 'bb');
    const row = await run(await makeConfig());
    const check = () =>
      testS3PathTree({
        artifactPath: row.artifactPath!,
        destinationS3Profile: profile,
        manifestSha256: row.artifactSha256,
        expectedFileCount: row.fileCount,
        expectedTotalSize: row.totalSize,
        log: () => {},
      } as unknown as Parameters<typeof testS3PathTree>[0]);
    s3.objects.set('www/leftover', Buffer.from('not from this run'));
    await check();
    s3.objects.delete('www/b.txt');
    await expect(check()).rejects.toThrow(/missing from S3.*b\.txt/);
  });

  test('restoring in place keeps the permissions of existing files', async () => {
    await fs.writeFile(path.join(src, 'run.sh'), '#!/bin/sh', { mode: 0o755 });
    await fs.writeFile(path.join(src, 'key'), 'k');
    await fs.chmod(path.join(src, 'key'), 0o600);
    await fs.chmod(src, 0o750);
    const row = await run(await makeConfig());
    for (const includePaths of [undefined, ['run.sh', 'key']]) {
      await fs.writeFile(path.join(src, 'run.sh'), 'changed since');
      await fs.writeFile(path.join(src, 'key'), 'changed since');
      await restore(row.id, src, includePaths);
      expect(await fs.readFile(path.join(src, 'run.sh'), 'utf8')).toBe('#!/bin/sh');
      expect([await mode(src), await mode(path.join(src, 'run.sh')), await mode(path.join(src, 'key'))]).toEqual(['750', '755', '600']);
    }
  });

  test('a new target is readable, not 0700/0600 like the staging folder', async () => {
    await fs.mkdir(path.join(src, 'dir'));
    await fs.writeFile(path.join(src, 'dir', 'a'), 'a');
    const row = await run(await makeConfig());
    const target = path.join(root, `new-${seq}`);
    await restore(row.id, target);
    const umask = process.umask();
    expect(await mode(path.join(target, 'dir'))).toBe((0o755 & ~umask).toString(8));
    expect(await mode(path.join(target, 'dir', 'a'))).toBe((0o644 & ~umask).toString(8));
  });

  test('a tree at the bucket root can be restored', async () => {
    await fs.writeFile(path.join(src, 'a'), 'a');
    const row = await run(await makeConfig({ destinationPath: '/' }));
    const target = path.join(root, `rootout-${seq}`);
    await restore(row.id, target);
    expect(await fs.readdir(target)).toEqual(['a']);
  });

  test('an unstorable file fails the run and names it', async () => {
    await fs.writeFile(path.join(src, 'a'), 'a');
    const long = path.join(src, ...Array.from({ length: 6 }, () => 'n'.repeat(200)));
    await fs.mkdir(path.dirname(long), { recursive: true });
    await fs.writeFile(long, 'x');
    const config = await makeConfig();
    await expect(run(config)).rejects.toThrow(/could not be stored on S3/);
    const row = await db.query.backupHistory.findFirst({
      where: (item, { eq }) => eq(item.configId, config.id),
    });
    expect(row).toMatchObject({ status: 'failed' });
    expect(row!.errorMessage).toContain('longer than 1024 bytes');
    expect(s3.objects.has('www/a')).toBe(true);
  });

  test('a linked copy takes only the files of the parent run', async () => {
    await fs.writeFile(path.join(src, 'a'), 'a');
    await fs.writeFile(path.join(src, 'gone'), 'x');
    const parent = await makeConfig();
    await run(parent);
    await fs.rm(path.join(src, 'gone'));
    const parentRun = await run(parent);
    const copyDest = path.join(storageRoot, `copy-${seq}`);
    const copy = await makeConfig({
      sourcePath: 'linked-copy',
      copyOfConfigId: parent.id,
      destinationKind: 'local',
      destinationS3ProfileId: null,
      destinationS3Profile: null,
      destinationPath: copyDest,
    });
    const entry = await createBackupHistoryEntry(copy.id);
    await executeLinkedCopy(copy, entry!.id, {
      parentConfig: parent,
      parentSnapshot: null,
      parentRun: {
        id: parentRun.id,
        artifactPath: parentRun.artifactPath!,
        artifactSha256: parentRun.artifactSha256,
      },
    });
    expect(await fs.readdir(copyDest)).toEqual(['a']);
  });

  test('the run records which endpoint and bucket it used', async () => {
    await fs.writeFile(path.join(src, 'a'), 'a');
    const row = await run(await makeConfig());
    expect(JSON.parse(row.configSnapshot!).destinationS3Location).toBe(
      `${s3.profile.endpoint}|${s3.profile.bucket}`
    );
  });
});
