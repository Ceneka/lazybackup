import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { spawnSync } from 'child_process';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as dbSchema from '@/lib/db/schema';
import type { BackupConfigWithEndpoints } from './index';

process.env.NEXT_RUNTIME = 'nodejs';
setDefaultTimeout(30_000);
const previous = {
  DATABASE_URL: process.env.DATABASE_URL,
  ALLOW_ARBITRARY_LOCAL_PATHS: process.env.ALLOW_ARBITRARY_LOCAL_PATHS,
  BACKUP_STORAGE_PATH: process.env.BACKUP_STORAGE_PATH,
};
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-include-paths-')));
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = path.join(root, 'storage');
process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true';

const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { ageKeys, backupConfigs, backupHistory } = dbSchema;
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const { executeBackup, executeLinkedCopy, restorePathBackup } = await import(
  `./index.ts?include=${Date.now()}`
);

const keyPair = await generateAgeKeyPair();
await db.insert(ageKeys).values({
  id: 'include-paths-key',
  label: 'test',
  identity: keyPair.identity,
  recipient: keyPair.recipient,
  status: 'active',
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});

const withRsync = test.skipIf(spawnSync('rsync', ['--version']).status !== 0);
let dir = '';
let counter = 0;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(root, 'case-'));
});

async function write(file: string, body: string): Promise<string> {
  const full = path.join(dir, file);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, body);
  return full;
}

function config(overrides: Partial<BackupConfigWithEndpoints> = {}): BackupConfigWithEndpoints {
  return {
    id: `c${(counter += 1)}`,
    name: 'include paths',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: path.join(dir, 'src'),
    destinationPath: path.join(dir, 'dst'),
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
    destinationS3Profile: null,
    destinationPeer: null,
    sourceGitRepo: null,
    ...overrides,
  } as BackupConfigWithEndpoints;
}

async function run(cfg: BackupConfigWithEndpoints) {
  await db
    .insert(backupConfigs)
    .values({
      id: cfg.id,
      name: cfg.name,
      sourceKind: 'local',
      sourceType: 'path',
      sourcePath: cfg.sourcePath,
      destinationKind: 'local',
      destinationPath: cfg.destinationPath,
      schedule: cfg.schedule,
      enableDedup: Boolean(cfg.enableDedup),
      enableEncryption: Boolean(cfg.enableEncryption),
      enableVersioning: Boolean(cfg.enableVersioning),
      allowEmptySource: Boolean(cfg.allowEmptySource),
      includePaths: cfg.includePaths ?? null,
    })
    .onConflictDoNothing();
  const id = `h${(counter += 1)}`;
  await db.insert(backupHistory).values({
    id,
    configId: cfg.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(buildRestoreSnapshot(cfg)),
  });
  await executeBackup(cfg, id).catch(() => {});
  const row = (await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
  }))!;
  return { row, id };
}

async function seedTree() {
  await write('src/public/keep.txt', 'keep');
  await write('src/public/a/keep.txt', 'keep-a');
  await write('src/public/secret.log', 'drop by user exclude');
  await write('src/public/nested/deep.txt', 'deep');
  await write('src/public-bk/sibling.txt', 'sibling with common prefix');
  await write('src/a/b/c/deep.txt', 'nested pick');
  await write('src/a/b/other.txt', 'not picked');
  await write('src/a/only.txt', 'not picked');
  await write('src/top.txt', 'not picked');
}

describe('includePaths during runs', () => {
  withRsync('plain path copies only chosen folders and still applies exclude patterns', async () => {
    await seedTree();
    const cfg = config({ includePaths: 'public\na/b/c', excludePatterns: '*.log' });
    const { row } = await run(cfg);
    expect(row.status).toBe('success');
    const copied = (await fs.readdir(cfg.destinationPath)).sort();
    expect(copied).toEqual(['a', 'public']);
    expect(await fs.readdir(path.join(cfg.destinationPath, 'public')).then((v) => v.sort())).toEqual([
      'a',
      'keep.txt',
      'nested',
    ]);
    expect(
      await fs.readFile(path.join(cfg.destinationPath, 'public/nested/deep.txt'), 'utf8')
    ).toBe('deep');
    expect(
      await fs.readFile(path.join(cfg.destinationPath, 'a/b/c/deep.txt'), 'utf8')
    ).toBe('nested pick');
    expect(
      await fs.stat(path.join(cfg.destinationPath, 'public/secret.log')).catch(() => null)
    ).toBeNull();
    expect(
      await fs.stat(path.join(cfg.destinationPath, 'public-bk')).catch(() => null)
    ).toBeNull();
    expect(await fs.stat(path.join(cfg.destinationPath, 'top.txt')).catch(() => null)).toBeNull();
  });

  withRsync('deduplicated path copies only chosen folders', async () => {
    await seedTree();
    const cfg = config({ includePaths: 'public/a\npublic/nested', enableDedup: true });
    const { row, id } = await run(cfg);
    expect(row.status, row.errorMessage ?? '').toBe('success');
    const restored = path.join(dir, 'restored');
    await restorePathBackup(id, { confirm: true, allowRetarget: true, targetPath: restored });
    const names = (await fs.readdir(restored)).sort();
    expect(names).toEqual(['public']);
    expect(await fs.readdir(path.join(restored, 'public')).then((v) => v.sort())).toEqual([
      'a',
      'nested',
    ]);
    expect(await fs.readFile(path.join(restored, 'public/nested/deep.txt'), 'utf8')).toBe('deep');
    expect(await fs.readFile(path.join(restored, 'public/a/keep.txt'), 'utf8')).toBe('keep-a');
    expect(
      await fs.stat(path.join(restored, 'public/secret.log')).catch(() => null)
    ).toBeNull();
  });

  withRsync('encrypted path copies only chosen folders', async () => {
    await seedTree();
    const cfg = config({ includePaths: 'public\npublic-bk', enableEncryption: true });
    const { row, id } = await run(cfg);
    expect(row.status, row.errorMessage ?? '').toBe('success');
    const restored = path.join(dir, 'restored');
    await restorePathBackup(id, { confirm: true, allowRetarget: true, targetPath: restored });
    expect((await fs.readdir(restored)).sort()).toEqual(['public', 'public-bk']);
    expect(await fs.readFile(path.join(restored, 'public/keep.txt'), 'utf8')).toBe('keep');
    expect(await fs.readFile(path.join(restored, 'public-bk/sibling.txt'), 'utf8')).toBe(
      'sibling with common prefix'
    );
    expect(await fs.stat(path.join(restored, 'a')).catch(() => null)).toBeNull();
  });

  test('missing selected path fails before touching the destination', async () => {
    await seedTree();
    const cfg = config({ includePaths: 'public\nrenamed' });
    const { row } = await run(cfg);
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain(
      'Only these folders: not found in the source: renamed (renamed, deleted or not mounted?). Nothing was changed at the destination.'
    );
    expect(await fs.stat(cfg.destinationPath).catch(() => null)).toBeNull();
  });

  test('pre-backup commands run before the selected-path check', async () => {
    await write('src/other.txt', 'x');
    const cfg = config({
      includePaths: 'later',
      preBackupCommands: `mkdir -p '${path.join(dir, 'src/later')}' && printf made > '${path.join(dir, 'src/later/x.txt')}'`,
    });
    const { row } = await run(cfg);
    expect(row.status, row.errorMessage ?? '').toBe('success');
    expect(await fs.readFile(path.join(cfg.destinationPath, 'later/x.txt'), 'utf8')).toBe('made');
  });

  test('a symlink parent fails with a clear message', async () => {
    await write('src/real/sub/a.txt', 'a');
    await fs.symlink('real', path.join(dir, 'src/link'));
    const cfg = config({ includePaths: 'link/sub' });
    const { row } = await run(cfg);
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('symbolic link (link)');
    expect(row.errorMessage).toContain('Nothing was changed at the destination.');
    expect(await fs.stat(cfg.destinationPath).catch(() => null)).toBeNull();
  });

  test('allowEmptySource turns a missing selected path into a warning', async () => {
    await write('src/other.txt', 'x');
    const cfg = config({ includePaths: 'missing', allowEmptySource: true });
    const { row } = await run(cfg);
    expect(row.status, row.errorMessage ?? '').toBe('success');
    expect(row.logOutput).toContain('WARNING:');
    expect(row.logOutput).toContain('not found in the source: missing');
    expect(row.logOutput).toContain('empty source is allowed');
  });

  test('linked copies of a selected parent copy the whole parent destination tree', async () => {
    await write('parent-public/a.txt', 'a');
    await write('parent-other/b.txt', 'b');
    const parentDest = path.join(dir, 'parent-public');
    const parentOther = path.join(dir, 'parent-other');
    await fs.mkdir(parentDest, { recursive: true });
    await fs.copyFile(path.join(parentOther, 'b.txt'), path.join(parentDest, 'b.txt'));
    const parent = config({
      id: `parent${(counter += 1)}`,
      name: 'parent',
      sourcePath: path.join(dir, 'src'),
      includePaths: 'public',
    });
    const copyDest = path.join(dir, 'copy');
    const copy = config({
      id: `copy${(counter += 1)}`,
      name: 'copy',
      copyOfConfigId: parent.id,
      sourcePath: 'linked-copy',
      destinationPath: copyDest,
      includePaths: 'public',
    });
    for (const cfg of [parent, copy]) {
      await db
        .insert(backupConfigs)
        .values({
          id: cfg.id,
          name: cfg.name,
          sourceKind: 'local',
          sourceType: 'path',
          sourcePath: cfg.sourcePath,
          destinationKind: 'local',
          destinationPath: cfg.destinationPath,
          schedule: cfg.schedule,
          includePaths: cfg.includePaths ?? null,
          copyOfConfigId: cfg.copyOfConfigId ?? null,
        })
        .onConflictDoNothing();
    }
    const historyId = `h${(counter += 1)}`;
    await db.insert(backupHistory).values({
      id: historyId,
      configId: copy.id,
      startTime: new Date(),
      status: 'running',
      configSnapshot: JSON.stringify(buildRestoreSnapshot(copy)),
    });
    await executeLinkedCopy(copy, historyId, {
      parentConfig: parent,
      parentSnapshot: buildRestoreSnapshot(parent),
      parentRun: { id: 'parent-run', artifactPath: parentDest, artifactSha256: null },
    });
    expect(await fs.readFile(path.join(copyDest, 'a.txt'), 'utf8')).toBe('a');
    expect(await fs.readFile(path.join(copyDest, 'b.txt'), 'utf8')).toBe('b');
  });
});
