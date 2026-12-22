import { afterAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import * as dbSchema from '@/lib/db/schema';
import { execFileSync } from 'child_process';
import { createWriteStream } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { pack } from 'tar-stream';

process.env.NEXT_RUNTIME = 'nodejs';

const previousDatabaseUrl = process.env.DATABASE_URL;
const previousStorage = process.env.BACKUP_STORAGE_PATH;
const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS;
const previousStaging = process.env.DEDUP_ARCHIVE_STAGING;
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-stream-wiring-'));
const storageRoot = path.join(root, 'backups');
await fs.mkdir(storageRoot, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
process.env.BACKUP_STORAGE_PATH = storageRoot;
delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS;

// Own client + mocked `@/lib/db` (same pattern as the other real-DB tests).
const realDbExports = { ...(await import('@/lib/db')) };
const dbClient = createClient({ url: process.env.DATABASE_URL!, timeout: 5000 });
const db = drizzle(dbClient, { schema: dbSchema });
mock.module('@/lib/db', () => ({ db }));
afterAll(() => {
  mock.module('@/lib/db', () => realDbExports);
  dbClient.close();
});
const { runMigration } = await import('@/lib/db/migrate');
await runMigration();
const { backupConfigs, backupHistory } = await import('@/lib/db/schema');
const { parseChunkManifest, landChunkedArtifact, createLocalChunkStore, chunkManifestName } =
  await import('@/lib/dedup');
const { buildRestoreSnapshot } = await import('./restore-snapshot');
const { executeBackup, restorePathBackup } = await import('./index');
import type { BackupConfigWithEndpoints } from './index';

afterAll(async () => {
  const restoreEnv = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  restoreEnv('DATABASE_URL', previousDatabaseUrl);
  restoreEnv('BACKUP_STORAGE_PATH', previousStorage);
  restoreEnv('ALLOW_ARBITRARY_LOCAL_PATHS', previousAllow);
  restoreEnv('DEDUP_ARCHIVE_STAGING', previousStaging);
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

function baseConfig(
  overrides: Partial<BackupConfigWithEndpoints> & {
    id: string;
    sourcePath: string;
    destinationPath: string;
  }
): BackupConfigWithEndpoints {
  return {
    name: 'Stream restore test',
    sourceKind: 'local',
    destinationKind: 'local',
    sourceType: 'path',
    schedule: '0 0 * * *',
    enabled: true,
    enableEncryption: false,
    enableDedup: true,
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
  };
}

async function insertConfig(config: BackupConfigWithEndpoints) {
  await db.insert(backupConfigs).values({
    id: config.id,
    name: config.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: config.sourcePath,
    destinationKind: 'local',
    destinationPath: config.destinationPath,
    schedule: config.schedule,
    enabled: true,
    enableEncryption: false,
    enableDedup: true,
    deleteExtraneous: false,
    enableVersioning: false,
    versionsToKeep: 5,
    enableFileRetention: false,
  });
}

async function readHistory(id: string) {
  const row = await db.query.backupHistory.findFirst({
    where: (rows, { eq }) => eq(rows.id, id),
  });
  if (!row) throw new Error(`Missing history row ${id}`);
  return row;
}

async function runBackup(config: BackupConfigWithEndpoints, historyId: string) {
  await insertConfig(config);
  await db.insert(backupHistory).values({
    id: historyId,
    configId: config.id,
    startTime: new Date(),
    status: 'running',
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
  });
  await executeBackup(config, historyId);
  return readHistory(historyId);
}

/** A successful history row for a `.tar.gz` landed as a deduplicated artifact. */
async function landArchiveRun(id: string, archive: string) {
  const destDir = path.join(storageRoot, `${id}-dest`);
  const landed = await landChunkedArtifact({
    localFilePath: archive,
    archiveName: path.basename(archive),
    store: createLocalChunkStore({ baseDir: destDir }),
    manifestRelPath: chunkManifestName(path.basename(archive)),
    encryption: null,
  });
  const config = baseConfig({ id, sourcePath: path.join(root, `${id}-src`), destinationPath: destDir });
  await insertConfig(config);
  await db.insert(backupHistory).values({
    id: `${id}-run`,
    configId: id,
    startTime: new Date(),
    endTime: new Date(),
    status: 'success',
    artifactPath: path.join(destDir, landed.manifestRelPath),
    artifactSha256: landed.manifestSha256,
    configSnapshot: JSON.stringify(buildRestoreSnapshot(config)),
  });
  return `${id}-run`;
}

async function restoreWith(mode: 'stage' | 'stream', historyId: string, target: string) {
  const previous = process.env.DEDUP_ARCHIVE_STAGING;
  process.env.DEDUP_ARCHIVE_STAGING = mode;
  try {
    return await restorePathBackup(historyId, {
      confirm: true,
      targetPath: target,
      allowRetarget: true,
    });
  } finally {
    if (previous === undefined) delete process.env.DEDUP_ARCHIVE_STAGING;
    else process.env.DEDUP_ARCHIVE_STAGING = previous;
  }
}

/**
 * Byte-exact listing (names as raw bytes): type, mode, mtime (ns), size,
 * content, symlink target. Hard links are compared by content: the staged
 * flow's rsync (no -H) stores them as separate files.
 */
async function listTree(dir: string, options: { skipRootMtime?: boolean } = {}): Promise<string[]> {
  const out: string[] = [];
  const describe = async (full: Buffer, rel: string, isRoot: boolean) => {
    const st = await fs.lstat(full, { bigint: true });
    const mode = (Number(st.mode) & 0o7777).toString(8);
    const mtime = isRoot && options.skipRootMtime ? '-' : st.mtimeNs.toString();
    if (st.isSymbolicLink()) {
      out.push(`${rel} l ${(await fs.readlink(full, { encoding: 'buffer' })).toString('hex')}`);
    } else if (st.isDirectory()) {
      out.push(`${rel} d ${mode} ${mtime}`);
      const names = (await fs.readdir(full, { encoding: 'buffer' })) as Buffer[];
      names.sort(Buffer.compare);
      for (const name of names) {
        await describe(
          Buffer.concat([full, Buffer.from('/'), name]),
          rel ? `${rel}/${name.toString('hex')}` : name.toString('hex'),
          false
        );
      }
    } else {
      const content = await fs.readFile(full);
      const digest = (await import('crypto')).createHash('sha256').update(content).digest('hex');
      out.push(`${rel} f ${mode} ${mtime} ${content.length} ${digest}`);
    }
  };
  await describe(Buffer.from(dir), '', true);
  return out;
}

/**
 * Move every mtime (dirs last) well into the past: rsync compares times at
 * whole-second precision, so a directory created in the same second as the
 * backup would keep its restore-time mtime in the staged flow.
 */
async function ageTree(dir: string | Buffer, seconds = 1_500_000_000.25): Promise<void> {
  const base = Buffer.isBuffer(dir) ? dir : Buffer.from(dir);
  const names = (await fs.readdir(base, { encoding: 'buffer' })) as Buffer[];
  for (const name of names) {
    const full = Buffer.concat([base, Buffer.from('/'), name]);
    const st = await fs.lstat(full);
    if (st.isDirectory()) await ageTree(full, seconds - 100);
    else if (st.isFile()) await fs.utimes(full, seconds - 50, seconds - 50);
  }
  await fs.utimes(base, seconds, seconds);
}

async function watchTmp(fn: () => Promise<void>): Promise<string[]> {
  const runTmp = await fs.mkdtemp(path.join(root, 'tmpdir-'));
  const previousTmp = process.env.TMPDIR;
  process.env.TMPDIR = runTmp;
  const seen = new Set<string>();
  let watching = true;
  const watcher = (async () => {
    while (watching) {
      for (const name of await fs.readdir(runTmp).catch(() => [])) seen.add(name);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  })();
  try {
    await fn();
  } finally {
    watching = false;
    await watcher;
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
  }
  return [...seen].filter(
    (name) => name.startsWith('lazybackup-path-extract-') || name.startsWith('lazybackup-dedup-')
  );
}

async function expectSameRestore(historyId: string, name: string) {
  const staged = path.join(root, `${name}-staged`);
  const streamed = path.join(root, `${name}-streamed`);
  const stagedResult = await restoreWith('stage', historyId, staged);
  expect(stagedResult.log).toContain('Deduplicated restore: staging the archive');
  let streamedLog = '';
  const leftovers = await watchTmp(async () => {
    streamedLog = (await restoreWith('stream', historyId, streamed)).log;
  });
  expect(leftovers).toEqual([]);
  expect(streamedLog).toContain('Deduplicated restore: streaming the archive from the chunk store');
  expect(streamedLog).toContain('Transfer: tar stream (no temporary archive)');
  expect(await listTree(streamed)).toEqual(await listTree(staged));
  return { staged, streamed, streamedLog };
}

describe('deduplicated path restore: stage vs stream', () => {
  test('incremental producer archive (tar-member-fastcdc-v1)', async () => {
    const sourceDir = path.join(root, 'inc-src');
    await fs.mkdir(path.join(sourceDir, 'sub', 'deep'), { recursive: true });
    await fs.writeFile(path.join(sourceDir, 'a.txt'), 'alpha\n');
    await fs.writeFile(path.join(sourceDir, 'sub', 'run.sh'), '#!/bin/sh\n');
    await fs.chmod(path.join(sourceDir, 'sub', 'run.sh'), 0o750);
    await fs.writeFile(path.join(sourceDir, 'sub', 'deep', 'big.bin'), Buffer.alloc(600_000, 9));
    await fs.symlink('../a.txt', path.join(sourceDir, 'sub', 'up.lnk'));
    await fs.link(path.join(sourceDir, 'a.txt'), path.join(sourceDir, 'hard.txt'));
    await ageTree(sourceDir);
    await fs.utimes(path.join(sourceDir, 'a.txt'), new Date('2021-05-06T07:08:09Z'), new Date('2021-05-06T07:08:09Z'));
    const config = baseConfig({
      id: 'cfg-inc',
      sourcePath: sourceDir,
      destinationPath: path.join(storageRoot, 'inc-dest'),
    });
    const history = await runBackup(config, 'hist-inc');
    expect(history.status).toBe('success');
    const manifest = parseChunkManifest(await fs.readFile(history.artifactPath!));
    expect(manifest.chunker.algorithm).toBe('tar-member-fastcdc-v1');
    const { streamed } = await expectSameRestore('hist-inc', 'inc');
    expect(await fs.readFile(path.join(streamed, 'hard.txt'), 'utf8')).toBe('alpha\n');
    expect(await fs.readlink(path.join(streamed, 'sub', 'up.lnk'))).toBe('../a.txt');
  });

  test('full-tar fallback archive (non-UTF-8 names, hard links stored as files)', async () => {
    const sourceDir = path.join(root, 'fulltar-src');
    await fs.mkdir(path.join(sourceDir, 'sub'), { recursive: true });
    const oddName = Buffer.from([0x6f, 0x64, 0x64, 0xe9, 0x2e, 0x74, 0x78, 0x74]);
    await fs.writeFile(Buffer.concat([Buffer.from(`${sourceDir}/`), oddName]), 'latin1 name\n');
    await fs.writeFile(path.join(sourceDir, 'plain.txt'), 'plain\n');
    await fs.link(path.join(sourceDir, 'plain.txt'), path.join(sourceDir, 'sub', 'plain-link.txt'));
    await ageTree(sourceDir);
    const config = baseConfig({
      id: 'cfg-fulltar',
      sourcePath: sourceDir,
      destinationPath: path.join(storageRoot, 'fulltar-dest'),
    });
    const history = await runBackup(config, 'hist-fulltar');
    expect(history.status).toBe('success');
    expect(history.logOutput).toContain('streaming a full tar from the source');
    const { streamed } = await expectSameRestore('hist-fulltar', 'fulltar');
    const names = (await fs.readdir(streamed, { encoding: 'buffer' })) as Buffer[];
    expect(names.some((name) => name.equals(oddName))).toBe(true);
    expect(await fs.readFile(path.join(streamed, 'sub', 'plain-link.txt'), 'utf8')).toBe('plain\n');
  });

  test('system tar archive (fastcdc-gear32-v1): long names, pax headers, hard links', async () => {
    const work = path.join(root, 'gear-src');
    const top = path.join(work, 'project');
    const long = 'd'.repeat(120);
    await fs.mkdir(path.join(top, long), { recursive: true });
    await fs.writeFile(path.join(top, long, `${'f'.repeat(150)}.txt`), 'long name\n');
    await fs.writeFile(path.join(top, 'data.bin'), Buffer.alloc(300_000, 5));
    await fs.link(path.join(top, 'data.bin'), path.join(top, 'data-link.bin'));
    await fs.symlink(`${long}/${'f'.repeat(150)}.txt`, path.join(top, 'long.lnk'));
    await ageTree(top);
    await fs.utimes(path.join(top, 'data.bin'), 1_600_000_000.123456, 1_600_000_000.123456);
    const archive = path.join(work, 'project.tar.gz');
    execFileSync('tar', ['--format=posix', '-czf', archive, '-C', work, 'project']);
    const historyId = await landArchiveRun('cfg-gear', archive);
    const manifest = parseChunkManifest(
      await fs.readFile((await readHistory(historyId)).artifactPath!)
    );
    expect(manifest.chunker.algorithm).toBe('fastcdc-gear32-v1');
    const { streamed } = await expectSameRestore(historyId, 'gear');
    // Sub-second mtimes from the pax headers survive the stream.
    const st = await fs.stat(path.join(streamed, 'data.bin'), { bigint: true });
    expect(st.mtimeNs % 1_000_000_000n).not.toBe(0n);
  });

  test('a single-file archive restores to the exact target path', async () => {
    const work = path.join(root, 'single-src');
    await fs.mkdir(work, { recursive: true });
    await fs.writeFile(path.join(work, 'app.db'), Buffer.alloc(200_000, 1));
    await fs.chmod(path.join(work, 'app.db'), 0o600);
    const archive = path.join(work, 'app.db.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', work, 'app.db']);
    const historyId = await landArchiveRun('cfg-single', archive);
    const staged = path.join(root, 'single-out', 'staged.db');
    const streamed = path.join(root, 'single-out', 'streamed.db');
    await restoreWith('stage', historyId, staged);
    const result = await restoreWith('stream', historyId, streamed);
    expect(result.log).toContain('Single-file backup: restored to the exact target path');
    const [a, b] = await Promise.all([fs.stat(staged), fs.stat(streamed)]);
    expect(b.isFile()).toBe(true);
    expect(b.mode).toBe(a.mode);
    expect(Math.floor(b.mtimeMs / 1000)).toBe(Math.floor(a.mtimeMs / 1000));
    expect((await fs.readFile(streamed)).equals(await fs.readFile(staged))).toBe(true);
    expect((await fs.readdir(path.join(root, 'single-out'))).sort()).toEqual([
      'staged.db',
      'streamed.db',
    ]);
  });

  test('an unsafe archive fails the check pass and the target is never created', async () => {
    const work = path.join(root, 'unsafe-src');
    await fs.mkdir(work, { recursive: true });
    const archive = path.join(work, 'unsafe.tar.gz');
    const tar = pack();
    const writing = pipeline(tar, createGzip(), createWriteStream(archive));
    tar.entry({ type: 'directory', name: 'app/' });
    tar.entry({ name: 'app/ok.txt' }, 'ok');
    tar.entry({ name: 'app/../../escape.txt' }, 'evil');
    tar.finalize();
    await writing;
    const historyId = await landArchiveRun('cfg-unsafe', archive);
    const target = path.join(root, 'unsafe-out', 'restored');
    await expect(restoreWith('stream', historyId, target)).rejects.toThrow(/path traversal/);
    await expect(fs.lstat(path.join(root, 'unsafe-out'))).rejects.toThrow();
  });
});
