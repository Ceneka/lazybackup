import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { eq } from 'drizzle-orm';
import { spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as schema from '@/lib/db/schema';
import { ageKeys, backupConfigs, backupHistory, settings } from '@/lib/db/schema';
import { generateAgeKeyPair } from '@/lib/crypto/age';

process.env.NEXT_RUNTIME = 'nodejs';

const previousEnv = {
  DATABASE_URL: process.env.DATABASE_URL,
  BACKUP_STORAGE_PATH: process.env.BACKUP_STORAGE_PATH,
};
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-empty-source-'));
const storage = path.join(root, 'backups');
await fs.mkdir(storage);
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storage;

const realDb = { ...(await import('@/lib/db')) };
const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const db = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db }));

// Fresh copies bound to this file's database (plain `bun test` shares modules).
const bust = `empty-source=${Date.now()}`;
const realHistory = { ...(await import('./history')) };
const realGuard = { ...(await import('./empty-source-guard')) };
const freshHistory = await import(`./history.ts?${bust}`);
const freshGuard = (await import(`./empty-source-guard.ts?${bust}`)) as typeof realGuard;
mock.module('./history', () => freshHistory);
mock.module('@/lib/backup/history', () => freshHistory);
mock.module('@/lib/backup/empty-source-guard', () => freshGuard);

const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { executeBackup, executeLinkedCopy } = (await import(
  `./index.ts?${bust}`
)) as typeof import('./index');
const { isNonRetryableFailure } = await import('@/lib/scheduler/retry-policy');
const { buildListDockerVolumeFilesCommand } = await import('@/lib/docker/volumes');
import type { BackupConfigWithEndpoints } from './index';
import type { SourceSymlinkPolicy } from './empty-source-guard';

const {
  EMPTY_SOURCE_ERROR_PREFIX,
  buildRemoteSourceProbeCommand,
  configStoredFiles,
  guardEmptySource,
  probeDockerVolume,
  probeLocalSource,
  probeRemoteSource,
  probeS3Source,
} = freshGuard;

const keyPair = await generateAgeKeyPair();
await db.insert(ageKeys).values({
  id: 'empty-source-key',
  label: 'test',
  identity: keyPair.identity,
  recipient: keyPair.recipient,
  status: 'active',
});

afterAll(async () => {
  mock.module('@/lib/db', () => realDb);
  mock.module('./history', () => realHistory);
  mock.module('@/lib/backup/history', () => realHistory);
  mock.module('@/lib/backup/empty-source-guard', () => realGuard);
  client.close();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(root, { recursive: true, force: true });
});

let seq = 0;
let source = '';
let dest = '';
beforeEach(async () => {
  seq += 1;
  source = path.join(root, `src-${seq}`);
  dest = path.join(storage, `dest-${seq}`);
  await fs.mkdir(source);
});

async function makeConfig(overrides: Partial<BackupConfigWithEndpoints> = {}) {
  const config: BackupConfigWithEndpoints = {
    id: `cfg-${seq}`,
    name: `Backup ${seq}`,
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    sourcePath: source,
    destinationPath: dest,
    schedule: '0 0 * * *',
    enabled: true,
    enableVersioning: false,
    server: null,
    destinationServer: null,
    sourceS3Profile: null,
    destinationS3Profile: null,
    ...overrides,
  };
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: config.sourcePath,
    destinationKind: 'local',
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    copyOfConfigId: config.copyOfConfigId ?? null,
  });
  return config;
}

let clock = Date.now() - 1_000_000;
async function addHistory(
  configId: string,
  values: Partial<typeof backupHistory.$inferInsert> = {}
): Promise<string> {
  const id = `h-${configId}-${(clock += 1000)}`;
  await db
    .insert(backupHistory)
    .values({ id, configId, startTime: new Date(clock), status: 'running', ...values });
  return id;
}

async function run(config: BackupConfigWithEndpoints) {
  const id = await addHistory(config.id);
  const error = await executeBackup(config, id).then(
    () => null,
    (reason: Error) => reason
  );
  const row = (await db.query.backupHistory.findFirst({ where: eq(backupHistory.id, id) }))!;
  return { id, error, row };
}

/** Every path under the destination, so "untouched" means exactly that. */
async function tree(dir: string): Promise<string[]> {
  return ((await fs.readdir(dir, { recursive: true }).catch(() => [])) as string[]).sort();
}

async function emptySource() {
  await fs.rm(source, { recursive: true });
  await fs.mkdir(source);
}

describe('empty source guard on real runs', () => {
  const modes: Array<[string, Partial<BackupConfigWithEndpoints>]> = [
    ['plain mirror with --delete', { deleteExtraneous: true }],
    ['plain versioned', { enableVersioning: true, versionsToKeep: 1 }],
    ['encrypted', { enableEncryption: true }],
    ['encrypted versioned', { enableEncryption: true, enableVersioning: true, versionsToKeep: 1 }],
    ['dedup', { enableDedup: true }],
    ['dedup versioned', { enableDedup: true, enableVersioning: true, versionsToKeep: 1 }],
  ];
  for (const [label, overrides] of modes) {
    test(`${label}: an emptied source fails and leaves the destination untouched`, async () => {
      await fs.writeFile(path.join(source, 'a'), 'x');
      const config = await makeConfig(overrides);
      const good = await run(config);
      expect(good.error).toBeNull();
      expect(good.row.sourceHasFiles).toBe(true);
      const before = await tree(dest);
      expect(before.length).toBeGreaterThan(0);

      await emptySource();
      // Empty folders are not data: a bare mount point may well have some.
      await fs.mkdir(path.join(source, 'mnt', 'sub'), { recursive: true });
      for (let i = 0; i < 2; i += 1) {
        const bad = await run(config);
        expect(bad.error?.message).toStartWith(EMPTY_SOURCE_ERROR_PREFIX);
        expect(bad.row.status).toBe('failed');
        expect(bad.row.errorMessage).toContain('Allow empty source');
      }
      expect(await tree(dest)).toEqual(before);
      const kept = await db.query.backupHistory.findFirst({
        where: eq(backupHistory.id, good.id),
      });
      expect(kept?.artifactRemoved).toBe(false);
    });
  }

  test('files that are all excluded count as an empty source', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const config = await makeConfig({ deleteExtraneous: true });
    expect((await run(config)).error).toBeNull();
    const bad = await run({ ...config, excludePatterns: '*.txt' });
    expect(bad.error?.message).toStartWith(EMPTY_SOURCE_ERROR_PREFIX);
    expect(await tree(dest)).toEqual(['a.txt']);
  });

  test('a first run of an empty source succeeds with a warning', async () => {
    const config = await makeConfig();
    for (let i = 0; i < 2; i += 1) {
      const { error, row } = await run(config);
      expect(error).toBeNull();
      expect(row.sourceHasFiles).toBe(false);
      expect(row.logOutput).toContain('WARNING: the source has no files');
    }
  });

  test('a source reduced to rsync-unsafe symlinks fails and keeps the mirror', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const config = await makeConfig({ deleteExtraneous: true });
    const good = await run(config);
    expect(good.error).toBeNull();
    expect(good.row.sourceHasFiles).toBe(true);
    const before = await tree(dest);
    await emptySource();
    await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
    await fs.mkdir(path.join(source, 'nested'));
    await fs.symlink('../../outside', path.join(source, 'nested', 'escape'));
    const bad = await run(config);
    expect(bad.error?.message).toStartWith(EMPTY_SOURCE_ERROR_PREFIX);
    expect(bad.error?.message).toContain('2 symlinks point outside the source and are not copied');
    expect(bad.row.status).toBe('failed');
    expect(bad.row.sourceHasFiles).toBe(false);
    expect(await tree(dest)).toEqual(before);
  });

  test('a safe relative symlink alone counts as content for a plain mirror', async () => {
    await fs.symlink('inside-target', path.join(source, 'link'));
    const config = await makeConfig({ deleteExtraneous: true });
    const { error, row } = await run(config);
    expect(error).toBeNull();
    expect(row.sourceHasFiles).toBe(true);
    expect(await fs.readlink(path.join(dest, 'link'))).toBe('inside-target');
  });

  for (const [label, overrides] of [
    ['encrypted', { enableEncryption: true }],
    ['dedup', { enableDedup: true }],
  ] as Array<[string, Partial<BackupConfigWithEndpoints>]>) {
    test(`${label}: an outside symlink is stored and counts as content`, async () => {
      await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
      const config = await makeConfig(overrides);
      const { error, row } = await run(config);
      expect(error).toBeNull();
      expect(row.sourceHasFiles).toBe(true);
      expect((await tree(dest)).length).toBeGreaterThan(0);
    });
  }

  test('allowEmptySource lets the run go on', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const config = await makeConfig({ deleteExtraneous: true, allowEmptySource: true });
    await run(config);
    await emptySource();
    const { error, row } = await run(config);
    expect(error).toBeNull();
    expect(row.logOutput).toContain('empty source is allowed');
    expect(await tree(dest)).toEqual([]);
  });

  test('a pre-backup command may bring the files back', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const config = await makeConfig();
    await run(config);
    await emptySource();
    const { error } = await run({
      ...config,
      preBackupCommands: `echo mounted > '${source}/a.txt'`,
    });
    expect(error).toBeNull();
  });

  test('the failure sends the normal failure webhook', async () => {
    const received: string[] = [];
    let arrived = () => {};
    const webhook = new Promise<void>((resolve) => (arrived = resolve));
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        received.push(await request.text());
        arrived();
        return new Response('ok');
      },
    });
    try {
      await db.insert(settings).values([
        { id: 'url', key: 'failureWebhookUrl', value: `http://127.0.0.1:${server.port}/hook` },
        { id: 'method', key: 'failureWebhookMethod', value: 'POST' },
      ]);
      await fs.writeFile(path.join(source, 'a.txt'), 'data');
      const config = await makeConfig();
      await run(config);
      await emptySource();
      await run(config);
      await webhook;
      expect(received).toHaveLength(1);
      expect(received[0]).toContain(EMPTY_SOURCE_ERROR_PREFIX);
    } finally {
      await server.stop(true);
      await db.delete(settings);
    }
  });

  test('the failure may be retried by the scheduler', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const config = await makeConfig();
    await run(config);
    await emptySource();
    const { error } = await run(config);
    expect(error).not.toBeNull();
    expect(isNonRetryableFailure(error!.message)).toBe(false);
  });

  test('a linked copy fails when the parent folder lost its files', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const parent = await makeConfig();
    const parentRun = await run(parent);
    expect(parentRun.error).toBeNull();
    const copyDest = path.join(storage, `copy-${seq}`);
    const copy = await makeConfig({
      id: `copy-${seq}`,
      sourcePath: 'linked-copy',
      destinationPath: copyDest,
      copyOfConfigId: parent.id,
    });
    const parentInput = {
      parentConfig: parent,
      parentSnapshot: null,
      parentRun: { id: parentRun.id, artifactPath: parentRun.row.artifactPath! },
    };
    // The parent's disk is gone; this is the copy's very first run.
    await fs.rm(dest, { recursive: true });
    await fs.mkdir(dest);
    const copyRun = await addHistory(copy.id);
    await expect(executeLinkedCopy(copy, copyRun, parentInput)).rejects.toThrow(
      /Source is empty.*parent backup/
    );
    expect(await tree(copyDest)).toEqual([]);

    // A parent run that was itself empty (first run or allowed) is followed.
    await db
      .update(backupHistory)
      .set({ sourceHasFiles: false })
      .where(eq(backupHistory.id, parentRun.id));
    await addHistory(copy.id, { status: 'success', sourceHasFiles: true });
    await executeLinkedCopy(copy, await addHistory(copy.id), parentInput);
  });

  test('a path linked copy with only skipped symlinks fails without touching its destination', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const parent = await makeConfig();
    const parentRun = await run(parent);
    expect(parentRun.error).toBeNull();
    const copyDest = path.join(storage, `copy-symlink-${seq}`);
    const copy = await makeConfig({
      id: `copy-symlink-${seq}`,
      sourcePath: 'linked-copy',
      destinationPath: copyDest,
      copyOfConfigId: parent.id,
    });
    await fs.rm(dest, { recursive: true });
    await fs.mkdir(dest);
    await fs.symlink('/etc/hosts', path.join(dest, 'absolute'));
    const copyRun = await addHistory(copy.id);
    await expect(
      executeLinkedCopy(copy, copyRun, {
        parentConfig: parent,
        parentSnapshot: null,
        parentRun: { id: parentRun.id, artifactPath: parentRun.row.artifactPath! },
      })
    ).rejects.toThrow(/Source is empty.*1 symlink points outside the source/);
    expect(await tree(copyDest)).toEqual([]);
  });
});

describe('configStoredFiles', () => {
  const cases: Array<[string, Partial<typeof backupHistory.$inferInsert>, boolean]> = [
    ['recorded files', { sourceHasFiles: true }, true],
    ['recorded empty', { sourceHasFiles: false, totalSize: 9999, artifactPath: '/d' }, false],
    ['old tree with bytes', { totalSize: 3, artifactPath: '/d' }, true],
    ['old empty tree', { fileCount: 1, totalSize: 0, artifactPath: '/d' }, false],
    ['old archive with data', { totalSize: 5000, artifactPath: '/d/a.tar.gz.age' }, true],
    ['old archive of nothing', { totalSize: 140, artifactPath: '/d/a.chunks.json' }, false],
    ['failed run', { status: 'failed', sourceHasFiles: true }, false],
  ];
  for (const [label, values, expected] of cases) {
    test(label, async () => {
      const config = await makeConfig();
      await addHistory(config.id, { status: 'success', ...values });
      // Newer empty successes (older versions recorded them) must not hide it.
      await addHistory(config.id, { status: 'success', totalSize: 0, artifactPath: '/d' });
      expect(await configStoredFiles(config.id)).toBe(expected);
    });
  }
});

describe('source probes', () => {
  /** Runs the exact command a source server would get. */
  const sh = async (command: string) => {
    const result = spawnSync('sh', ['-c', command], { maxBuffer: 64 * 1024 * 1024 });
    return {
      code: result.status,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
  const probes = {
    local: (excludes: string[], policy?: SourceSymlinkPolicy) =>
      probeLocalSource(source, excludes, undefined, policy),
    server: (excludes: string[], policy?: SourceSymlinkPolicy) =>
      probeRemoteSource(sh, source, excludes, undefined, policy),
  };
  for (const [kind, probe] of Object.entries(probes)) {
    test(`${kind}: files, folders, excludes and the folder's own name`, async () => {
      expect((await probe([])).state).toBe('empty');
      await fs.mkdir(path.join(source, 'cache', 'deep'), { recursive: true });
      expect((await probe([])).state).toBe('empty');
      await fs.writeFile(path.join(source, 'cache', 'deep', "it's\n1.log"), '');
      expect((await probe([])).state).toBe('files');
      for (const pattern of ['cache', '/cache/', '*.log', 'cache/**', '**/deep']) {
        expect([pattern, (await probe([pattern])).state]).toEqual([pattern, 'empty']);
      }
      expect((await probe([path.basename(source)])).state).toBe('files');
      await fs.symlink('cache/deep/1.log', path.join(source, 'link'));
      expect((await probe(['cache'])).state).toBe('files');
      await fs.rm(path.join(source, 'link'));
      await fs.symlink('/nowhere', path.join(source, 'link'));
      expect(await probe(['cache'])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
      expect((await probe(['cache'], 'all')).state).toBe('files');
    });

    test(`${kind}: safe, absolute, escaping and nested symlinks follow rsync --safe-links`, async () => {
      // A relative target that stays inside the tree is content, even if dangling.
      await fs.symlink('missing-target', path.join(source, 'safe'));
      expect((await probe([])).state).toBe('files');
      await fs.rm(path.join(source, 'safe'));

      // An absolute target is skipped.
      await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
      expect(await probe([])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
      await fs.rm(path.join(source, 'absolute'));

      // Escaping with `..` from the root and from a nested folder.
      await fs.symlink('../outside', path.join(source, 'escape'));
      expect(await probe([])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
      await fs.mkdir(path.join(source, 'nested', 'deep'), { recursive: true });
      await fs.symlink('../../outside', path.join(source, 'nested', 'escape'));
      expect(await probe([])).toEqual({
        state: 'empty',
        skippedSymlinks: 2,
        skippedSymlinkReason: 'outside-source',
      });
      // `../a` from nested/ stays inside the root; `../../a` from nested/deep stays inside.
      await fs.symlink('../a', path.join(source, 'nested', 'safe'));
      expect((await probe([])).state).toBe('files');
      await fs.rm(path.join(source, 'nested', 'safe'));
      await fs.symlink('../../a', path.join(source, 'nested', 'deep', 'safe'));
      expect((await probe([])).state).toBe('files');
      await fs.rm(path.join(source, 'nested', 'deep', 'safe'));
      // One step too high from nested/deep escapes.
      await fs.symlink('../../../a', path.join(source, 'nested', 'deep', 'escape'));
      expect(await probe([])).toEqual({
        state: 'empty',
        skippedSymlinks: 3,
        skippedSymlinkReason: 'outside-source',
      });
    });

    test(`${kind}: symlinks mix with excludes like files`, async () => {
      await fs.writeFile(path.join(source, 'skip.log'), '');
      await fs.writeFile(path.join(source, 'keep.txt'), '');
      await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
      await fs.symlink('keep.txt', path.join(source, 'good'));
      expect((await probe(['*.log'])).state).toBe('files');
      await fs.rm(path.join(source, 'keep.txt'));
      expect((await probe(['*.log', 'good'])).state).toBe('empty');
      await fs.rm(path.join(source, 'good'));
      expect(await probe(['*.log'])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
      // An excluded unsafe symlink is not counted.
      await fs.symlink('/etc/passwd', path.join(source, 'ignored-link'));
      expect(await probe(['*.log', 'ignored-link'])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
    });

    test(`${kind}: archive mode keeps every symlink; S3 tree mode stores none`, async () => {
      await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
      await fs.symlink('../outside', path.join(source, 'escape'));
      expect((await probe([], 'all')).state).toBe('files');
      expect(await probe([], 'none')).toEqual({
        state: 'empty',
        skippedSymlinks: 2,
        skippedSymlinkReason: 'not-stored',
      });
    });

    test(`${kind}: weird symlink names and targets are handled`, async () => {
      const weird = "-odd 'quoted'\nname";
      await fs.symlink('target with\nnewline', path.join(source, weird));
      expect((await probe([])).state).toBe('files');
      await fs.rm(path.join(source, weird));
      await fs.symlink('../../out\nside', path.join(source, weird));
      expect(await probe([])).toEqual({
        state: 'empty',
        skippedSymlinks: 1,
        skippedSymlinkReason: 'outside-source',
      });
    });

    test(`${kind}: a symlinked root and a single file have files`, async () => {
      await fs.writeFile(path.join(source, 'a'), '');
      const real = source;
      source = `${real}-link`;
      await fs.symlink(real, source);
      expect((await probe([])).state).toBe('files');
      source = path.join(real, 'a');
      expect((await probe([])).state).toBe('files');
    });

    test(`${kind}: a missing path is unknown, not empty`, async () => {
      await fs.rmdir(source);
      expect((await probe([])).state).toBe('unknown');
    });

    test.skipIf(process.getuid?.() === 0)(`${kind}: an unreadable folder is unknown`, async () => {
      const locked = path.join(source, 'locked');
      await fs.mkdir(locked, { mode: 0 });
      try {
        expect((await probe([])).state).toBe('unknown');
        expect((await probe(['locked'])).state).toBe('empty');
      } finally {
        await fs.chmod(locked, 0o700);
      }
    });
  }

  test.skipIf(process.getuid?.() === 0)('local: a readlink failure is unknown, never empty', async () => {
    const locked = path.join(source, 'locked');
    await fs.mkdir(locked);
    await fs.symlink('/etc/hosts', path.join(locked, 'link'));
    await fs.chmod(locked, 0o400);
    try {
      expect((await probeLocalSource(source, [])).state).toBe('unknown');
    } finally {
      await fs.chmod(locked, 0o700);
    }
  });

  test('server: too many excluded names is unknown, never empty', async () => {
    for (let i = 0; i < 20; i += 1) await fs.writeFile(path.join(source, `${i}.log`), '');
    expect((await probeRemoteSource(sh, source, ['*.log'], 40)).state).toBe('unknown');
    expect(buildRemoteSourceProbeCommand(source, [], 40)).toContain('head -c 40');
    await fs.symlink('/etc/hosts', path.join(source, 'link'));
    expect((await probeRemoteSource(sh, source, ['*.log'], 40)).state).toBe('unknown');
  });

  test('server: a failed readlink is unknown, never empty', async () => {
    await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
    const fakeBin = path.join(root, `fake-readlink-${seq}`);
    await fs.mkdir(fakeBin);
    await fs.writeFile(path.join(fakeBin, 'readlink'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const execWithFake = async (command: string) => {
      const result = spawnSync('sh', ['-c', command], {
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
      });
      return {
        code: result.status,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    const probe = await probeRemoteSource(execWithFake, source, []);
    expect(probe.state).toBe('unknown');
  });

  test('server: BusyBox find/readlink handle the probe command', async () => {
    const busybox = spawnSync('sh', ['-c', 'command -v busybox'], { encoding: 'utf8' })
      .stdout.trim();
    if (!busybox) return;
    const bin = path.join(root, `busybox-bin-${seq}`);
    await fs.mkdir(bin, { recursive: true });
    for (const applet of ['sh', 'find', 'readlink', 'head']) {
      await fs.symlink(busybox, path.join(bin, applet)).catch(() => undefined);
    }
    const runBusybox = async (command: string) => {
      const result = spawnSync(busybox, ['sh', '-c', command], {
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, PATH: bin },
      });
      return {
        code: result.status,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };
    await fs.writeFile(path.join(source, 'a.txt'), '');
    await fs.symlink('a.txt', path.join(source, 'safe'));
    expect((await probeRemoteSource(runBusybox, source, [])).state).toBe('files');
    await fs.rm(path.join(source, 'a.txt'));
    await fs.rm(path.join(source, 'safe'));
    await fs.symlink('/etc/hosts', path.join(source, 'absolute'));
    await fs.mkdir(path.join(source, 'nested'));
    await fs.symlink('../../outside', path.join(source, 'nested', 'escape'));
    expect(await probeRemoteSource(runBusybox, source, [])).toEqual({
      state: 'empty',
      skippedSymlinks: 2,
      skippedSymlinkReason: 'outside-source',
    });
    await fs.symlink('a.txt', path.join(source, 'nested', 'safe'));
    expect((await probeRemoteSource(runBusybox, source, [])).state).toBe('files');
    expect(
      (await probeRemoteSource(runBusybox, source, [], undefined, 'all')).state
    ).toBe('files');
  });

  test('s3: skips folder markers and excluded keys, stops at the first page with a file', async () => {
    const pages = [
      { Contents: [{ Key: 'p/' }, { Key: 'p/x.log' }], IsTruncated: true, NextContinuationToken: 't1' },
      { Contents: [{ Key: 'p/a/b.txt' }], IsTruncated: true, NextContinuationToken: 't2' },
    ];
    let calls = 0;
    const s3 = { send: async () => pages[calls++] } as never;
    expect((await probeS3Source(s3, 'b', 'p', ['*.log'])).state).toBe('files');
    expect(calls).toBe(2);
    const empty = { send: async () => ({ Contents: [{ Key: 'p/' }] }) } as never;
    expect((await probeS3Source(empty, 'b', '/p/', [])).state).toBe('empty');
  });

  test('docker volume: probes inside the read-only helper container', async () => {
    let command = '';
    // Stand in for the container: run its script in the source folder.
    const exec = async (value: string) => {
      command = value;
      return sh(
        `docker() { if [ "$1" = run ]; then for last; do :; done; cd '${source}' && sh -c "$last"; fi; }; ${value}`
      );
    };
    expect((await probeDockerVolume(exec, 'vol', [])).state).toBe('empty');
    expect(command).toContain('target=/data,readonly,volume-nocopy');
    await fs.writeFile(path.join(source, 'x.log'), '');
    expect((await probeDockerVolume(exec, 'vol', [])).state).toBe('files');
    expect((await probeDockerVolume(exec, 'vol', ['*.log'])).state).toBe('empty');
    // The same meaning as in the pack: anchored, and directories only.
    expect((await probeDockerVolume(exec, 'vol', ['/x.log'])).state).toBe('empty');
    expect((await probeDockerVolume(exec, 'vol', ['x.log/', './x.log'])).state).toBe('files');
    // Nothing after a `+` rule is applied by the pack, so the file is stored.
    expect((await probeDockerVolume(exec, 'vol', ['+ y', '*.log'])).state).toBe('files');
    expect(() => buildListDockerVolumeFilesCommand('../x', 'true')).toThrow();
  });

  test('server and volume runs use the guard; a broken probe only warns', async () => {
    const config = await makeConfig();
    await addHistory(config.id, { status: 'success', sourceHasFiles: true });
    const base = {
      configId: config.id,
      historyId: await addHistory(config.id),
      sourceKind: 'server',
      sourcePath: source,
      allowEmptySource: false,
      excludePatterns: [],
      remoteExec: sh,
    };
    await expect(guardEmptySource({ ...base, sourceType: 'path' })).rejects.toThrow(
      /Source is empty/
    );
    const reply = { code: 0, stdout: '', stderr: 'lazybackup-find-exit=0\n' };
    await expect(
      guardEmptySource({
        ...base,
        sourceType: 'docker_volume',
        sourcePath: 'vol',
        remoteExec: async () => reply,
      })
    ).rejects.toThrow(/Docker volume "vol"/);
    expect(
      await guardEmptySource({
        ...base,
        sourceType: 'path',
        remoteExec: async () => ({ code: 127, stdout: '', stderr: 'find: not found' }),
      })
    ).toContain('could not check whether the source has files: find: not found');
    expect(await guardEmptySource({ ...base, sourceType: 'database' })).toBe('');
  });
});
