/** Rules of plain path runs and their restores, end to end on local folders. */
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
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-path-rules-')));
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = path.join(root, 'storage');
process.env.ALLOW_ARBITRARY_LOCAL_PATHS = 'true';

const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { backupConfigs, backupHistory } = dbSchema;
const { buildRestoreSnapshot, parseRestoreSnapshot } = await import('./restore-snapshot');
const { comparePaths, findPathOverlap } = await import('./path-overlap');
const { unwrapNestedServerTree } = await import('./path-source-kind');
const { validateBackupConfig } = await import('./validate');
const { executeBackup, restorePathBackup } = await import(`./index.ts?rules=${Date.now()}`);
const { nestedDestinationFilters, planMirrorProtection } = await import('./mirror-protection');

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

function config(overrides: Partial<BackupConfigWithEndpoints>): BackupConfigWithEndpoints {
  return {
    id: `c${(counter += 1)}`,
    name: 'rules',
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
      enableVersioning: Boolean(cfg.enableVersioning),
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
  // A failed run rejects too; the row says why.
  await executeBackup(cfg, id).catch(() => {});
  return (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, id) }))!;
}

describe('source and destination on the same machine', () => {
  withRsync('a destination inside the source is left out, run after run', async () => {
    await write('src/a', 'a');
    await write('src/x/back[1]/kept', 'same name deeper');
    const cfg = config({ destinationPath: path.join(dir, 'src/back[1]') });
    for (let i = 0; i < 2; i += 1) {
      const row = await run(cfg);
      expect(row.errorMessage).toBeNull();
      expect(row.status).toBe('success');
      expect(row.logOutput).toContain('is inside the source: excluded');
    }
    expect((await fs.readdir(cfg.destinationPath)).sort()).toEqual(['a', 'x']);
    expect(await fs.readdir(path.join(cfg.destinationPath, 'x'))).toEqual(['back[1]']);
  });

  withRsync('backups inside the source do not hide that the source was emptied', async () => {
    for (const mode of [{ deleteExtraneous: true }, { enableVersioning: true }]) {
      const source = `src-${counter}`;
      await write(`${source}/a`, 'a');
      const cfg = config({
        sourcePath: path.join(dir, source),
        destinationPath: path.join(dir, source, 'back'),
        ...mode,
      });
      const good = await run(cfg);
      expect(good.status).toBe('success');
      await fs.rm(path.join(dir, source, 'a'));
      const emptied = await run(cfg);
      expect(emptied.errorMessage).toContain('Source is empty');
      expect(await fs.readFile(path.join(good.artifactPath!, 'a'), 'utf8')).toBe('a');
    }
  });

  withRsync('an include rule does not bring the destination back', async () => {
    await write('src/a', 'a');
    await write('src/skip/b', 'b');
    const cfg = config({
      destinationPath: path.join(dir, 'src/back'),
      excludePatterns: '*.old\n!\n+ back\n+ a\n*',
    });
    for (let i = 0; i < 2; i += 1) expect((await run(cfg)).errorMessage).toBeNull();
    expect(await fs.readdir(cfg.destinationPath)).toEqual(['a']);
  });

  test('a deduplicated backup inside its source does not store itself', async () => {
    await write('src/a', 'a');
    const cfg = config({ destinationPath: path.join(dir, 'src/back'), enableDedup: true });
    const first = await run(cfg);
    const second = await run(cfg);
    expect([first.status, second.status]).toEqual(['success', 'success']);
    const { log } = await restorePathBackup(second.id, {
      confirm: true,
      allowRetarget: true,
      targetPath: path.join(dir, 'restored'),
    });
    expect(log).toContain('completed successfully');
    expect(await fs.readdir(path.join(dir, 'restored'))).toEqual(['a']);
  });

  test('a destination that is the source is refused, also through a symlink', async () => {
    await write('src/a', 'a');
    await fs.symlink(path.join(dir, 'src'), path.join(dir, 'link'));
    const cfg = config({ destinationPath: path.join(dir, 'link') });
    const row = await run(cfg);
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('same folder as the source');
    const validation = await validateBackupConfig(cfg);
    expect(validation.ok).toBe(false);
    expect(validation.checks.find((check) => check.id === 'path-overlap')?.status).toBe('fail');
  });

  test('deletes never reach a source inside the destination', async () => {
    await write('dst/src/a', 'a');
    const row = await run(
      config({ sourcePath: path.join(dir, 'dst/src'), deleteExtraneous: true })
    );
    expect(row.errorMessage).toContain('would delete it');
    expect(await fs.readFile(path.join(dir, 'dst/src/a'), 'utf8')).toBe('a');
  });

  test('siblings and other machines do not overlap', async () => {
    const rules = { versioned: false, deleteExtraneous: true };
    expect(comparePaths({ source: '/a/b', destination: '/a/bc', ...rules }).problem).toBeNull();
    expect(comparePaths({ source: '/', destination: '/mnt/x', ...rules }).exclude).toBe('/mnt/x');
    const servers = {
      sourceKind: 'server',
      destinationKind: 'server',
      sourcePath: '/data',
      destinationPath: '/data/b',
      server: { id: 'a', host: 'h1', port: 22 },
    };
    const other = await findPathOverlap(
      { ...servers, destinationServer: { id: 'b', host: 'h2', port: 22 } },
      { deleteExtraneous: false }
    );
    expect(other.exclude).toBeNull();
    const same = await findPathOverlap(
      { ...servers, destinationServer: { id: 'b', host: 'H1', port: 22 } },
      { deleteExtraneous: false }
    );
    expect(same.exclude).toBe('/b');
  });

  test('on one server, a missing destination is resolved through its links', async () => {
    await write('src/a', 'a');
    await fs.symlink(path.join(dir, 'src'), path.join(dir, 'link'));
    const server = { id: 'a', host: 'h1', port: 22 };
    const overlap = await findPathOverlap(
      {
        sourceKind: 'server',
        destinationKind: 'server',
        sourcePath: path.join(dir, 'src'),
        destinationPath: path.join(dir, 'link/new folder/back'),
        server,
        destinationServer: server,
      },
      {
        deleteExtraneous: false,
        exec: async (command) => {
          const result = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
          return { code: result.status, stdout: result.stdout };
        },
      }
    );
    expect(overlap.exclude).toBe('/new folder/back');
  });
});

describe('single-file source', () => {
  withRsync('runs, records the shape and restores to the exact path', async () => {
    const source = await write('src/app.conf', 'v1');
    const cfg = config({ sourcePath: source, enableVersioning: true, deleteExtraneous: true });
    const row = await run(cfg);
    expect(row.errorMessage).toBeNull();
    expect(await fs.readdir(row.artifactPath!)).toEqual(['app.conf']);
    expect(parseRestoreSnapshot(row.configSnapshot)?.sourceIsFile).toBe(true);
    expect(row.fileCount).toBe(1);

    await fs.writeFile(source, 'v2');
    await restorePathBackup(row.id, { confirm: true });
    expect(await fs.readFile(source, 'utf8')).toBe('v1');
    // Choosing the only file in the browser and restoring in place is the same.
    await fs.writeFile(source, 'v3');
    await restorePathBackup(row.id, { confirm: true, includePaths: ['app.conf'] });
    expect(await fs.readFile(source, 'utf8')).toBe('v1');

    const copy = path.join(dir, 'other/name.conf');
    await restorePathBackup(row.id, { confirm: true, allowRetarget: true, targetPath: copy });
    expect(await fs.readFile(copy, 'utf8')).toBe('v1');
  });

  test('the folder that holds the file is refused as destination', async () => {
    const source = await write('src/app.conf', 'v1');
    const row = await run(config({ sourcePath: source, destinationPath: path.join(dir, 'src') }));
    expect(row.errorMessage).toContain('the backup would be the file itself');
  });
});

describe('restore of a local run', () => {
  withRsync('repairs a damaged file that kept its size and date', async () => {
    const file = await write('src/a', 'good');
    const row = await run(config({}));
    const { atime, mtime } = await fs.stat(file);
    await fs.writeFile(file, 'BAAD');
    await fs.utimes(file, atime, mtime);
    await restorePathBackup(row.id, { confirm: true });
    expect(await fs.readFile(file, 'utf8')).toBe('good');
  });
});

describe('trees stored one level too deep by scp -r', () => {
  const effective = { destinationKind: 'server' as const, sourcePath: '/srv/site/', snapshot: null };
  const unwrap = (history: { fileCount: number | null; totalSize: number | null }) =>
    unwrapNestedServerTree({ treePath: dir, effective, history });
  const empty = { fileCount: 0, totalSize: 0 };

  test('the folder named after the source is unwrapped only for runs with zero counts', async () => {
    await write('site/a', 'a');
    expect((await unwrap(empty))?.treePath).toBe(path.join(dir, 'site'));
    expect(await unwrap({ fileCount: 3, totalSize: 1 })).toBeNull();
    expect(await unwrap({ fileCount: null, totalSize: null })).toBeNull();
    await write('other', 'x');
    expect(await unwrap(empty)).toBeNull();
  });

  test('the newest relay folder is used, and a tie is refused', async () => {
    await write('lazybackup-relay-AAAAAA/a', 'old');
    await write('lazybackup-relay-BBBBBB/a', 'new');
    await fs.utimes(path.join(dir, 'lazybackup-relay-AAAAAA'), 1000, 1000);
    expect((await unwrap(empty))?.treePath).toBe(path.join(dir, 'lazybackup-relay-BBBBBB'));
    await fs.utimes(path.join(dir, 'lazybackup-relay-BBBBBB'), 1000, 1000);
    await expect(unwrap(empty)).rejects.toThrow('cannot be told apart');
  });
});

describe('mirror protection of other backups inside the destination', () => {
  test('nested destination filters protect every ancestor and the whole subtree', () => {
    expect(nestedDestinationFilters(['db'])).toEqual(['P /db/***']);
    expect(nestedDestinationFilters(['a', 'db'])).toEqual(['P /a/', 'P /a/db/***']);
    expect(nestedDestinationFilters(['a', 'b', 'db'])).toEqual([
      'P /a/',
      'P /a/b/',
      'P /a/b/db/***',
    ]);
    expect(nestedDestinationFilters(['a b', 'we*rd'])).toEqual([
      'P /a b/',
      'P /a b/we\\*rd/***',
    ]);
    const plan = planMirrorProtection({
      destinationNames: ['a', 'stale.txt'],
      ownNames: new Set(),
      sourceHasBackupEntries: true,
      nestedPaths: ['a/db'],
    });
    expect(plan.filters).toEqual(['P /a/', 'P /a/db/***']);
    expect(plan.log).toContain(
      'Mirror deletes: kept 1 other backup destination(s) inside it: /a/db'
    );
  });

  withRsync(
    'keeps a deeply nested other backup when the source has no ancestor folder, even with backup names in the source',
    async () => {
      const sourceA = path.join(dir, 'src-a');
      const sourceB = path.join(dir, 'src-b');
      await write('src-a/a.txt', 'A data');
      await write('src-a/2026-01-01_00-00-00/in-source.txt', 'from source');
      await write('src-b/keep.txt', 'B data');
      const destParent = path.join(dir, 'dst');
      const bCfg = config({
        sourcePath: sourceB,
        destinationPath: path.join(destParent, 'a', 'deep', 'db'),
      });
      expect((await run(bCfg)).status).toBe('success');
      await fs.mkdir(destParent, { recursive: true });
      await fs.writeFile(path.join(destParent, 'stale.txt'), 'stale');

      const aCfg = config({
        sourcePath: sourceA,
        destinationPath: destParent,
        deleteExtraneous: true,
      });
      const aRun = await run(aCfg);
      expect(aRun.status).toBe('success');
      expect(aRun.errorMessage).toBeNull();
      expect(
        await fs.readFile(path.join(destParent, 'a', 'deep', 'db', 'keep.txt'), 'utf8')
      ).toBe('B data');
      expect(await fs.readFile(path.join(destParent, 'a.txt'), 'utf8')).toBe('A data');
      expect(
        await fs.readFile(path.join(destParent, '2026-01-01_00-00-00', 'in-source.txt'), 'utf8')
      ).toBe('from source');
      await expect(fs.lstat(path.join(destParent, 'stale.txt'))).rejects.toThrow();
      expect(aRun.logOutput).toContain('Mirror deletes: kept');
      expect(aRun.logOutput).toContain('/a/deep/db');
    }
  );

  withRsync(
    'protects a nested other backup when the source also has the ancestor folder and the same nested folder',
    async () => {
      const sourceA = path.join(dir, 'src-a');
      const sourceB = path.join(dir, 'src-b');
      await write('src-b/keep.txt', 'B keep');
      await write('src-a/nested/mine.txt', 'mine');
      await write('src-a/nested/db/from-a.txt', 'from a');
      const destParent = path.join(dir, 'dst');
      const bCfg = config({
        sourcePath: sourceB,
        destinationPath: path.join(destParent, 'nested', 'db'),
      });
      expect((await run(bCfg)).status).toBe('success');
      await fs.mkdir(path.join(destParent, 'nested'), { recursive: true });
      await fs.writeFile(path.join(destParent, 'nested', 'old.txt'), 'old');
      await fs.writeFile(path.join(destParent, 'root-stale.txt'), 'stale');

      const aCfg = config({
        sourcePath: sourceA,
        destinationPath: destParent,
        deleteExtraneous: true,
      });
      const aRun = await run(aCfg);
      expect(aRun.status).toBe('success');
      expect(aRun.errorMessage).toBeNull();
      expect(
        await fs.readFile(path.join(destParent, 'nested', 'db', 'keep.txt'), 'utf8')
      ).toBe('B keep');
      expect(
        await fs.readFile(path.join(destParent, 'nested', 'db', 'from-a.txt'), 'utf8')
      ).toBe('from a');
      expect(await fs.readFile(path.join(destParent, 'nested', 'mine.txt'), 'utf8')).toBe(
        'mine'
      );
      await expect(fs.lstat(path.join(destParent, 'nested', 'old.txt'))).rejects.toThrow();
      await expect(fs.lstat(path.join(destParent, 'root-stale.txt'))).rejects.toThrow();
      expect(aRun.logOutput).toContain('/nested/db');
    }
  );

  withRsync(
    'keeps the own entries of another config that shares the same destination root',
    async () => {
      await write('src-a/a.txt', 'A data');
      const dest = path.join(dir, 'dst');
      await fs.mkdir(dest, { recursive: true });
      await fs.writeFile(path.join(dest, 'other.sql.gz'), 'other backup');
      await fs.writeFile(path.join(dest, 'stale.txt'), 'stale');
      await db.insert(backupConfigs).values({
        id: 'legacy-other',
        name: 'Other',
        sourceKind: 'local',
        sourceType: 'database',
        sourcePath: 'db',
        destinationKind: 'local',
        destinationPath: dest,
        schedule: '0 2 * * *',
      });
      await db.insert(backupHistory).values({
        id: 'legacy-other-run',
        configId: 'legacy-other',
        startTime: new Date(),
        status: 'success',
        artifactPath: path.join(dest, 'other.sql.gz'),
      });

      const aCfg = config({
        sourcePath: path.join(dir, 'src-a'),
        destinationPath: dest,
        deleteExtraneous: true,
      });
      const row = await run(aCfg);
      expect(row.status).toBe('success');
      expect(row.errorMessage).toBeNull();
      expect(await fs.readFile(path.join(dest, 'other.sql.gz'), 'utf8')).toBe('other backup');
      expect(await fs.readFile(path.join(dest, 'a.txt'), 'utf8')).toBe('A data');
      await expect(fs.lstat(path.join(dest, 'stale.txt'))).rejects.toThrow();
      expect(row.logOutput).toContain('Mirror deletes: kept 1 older backup item(s)');
    }
  );
});
