import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { gzipSync } from 'zlib';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from '@/lib/db/schema';

const execFileAsync = promisify(execFile);

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-selective-restore-'));
const dbPath = path.join(testRoot, 'data.db');
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath}`;
process.env.NEXT_RUNTIME = 'nodejs';

const client = createClient({ url: `file:${dbPath}` });
const testDb = drizzle(client, { schema });
mock.module('@/lib/db', () => ({ db: testDb }));

const tempDirs: string[] = [testRoot];

async function tempDir(prefix = 'lb-selective-case-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const { runMigration } = await import('@/lib/db/migrate');
const { backupConfigs, backupHistory, ageKeys } = schema;
const { listHistoryFiles, downloadHistoryFiles } = await import('./file-browser');
const { restorePathBackup } = await import('./index');
const { landChunkedArtifact } = await import('@/lib/dedup/land');
const { createLocalChunkStore } = await import('@/lib/dedup/store');
const { deriveChunkKey } = await import('@/lib/dedup/chunk-id');
const { generateAgeKeyPair } = await import('@/lib/crypto/age');
const {
  stageArchiveSelectionFromRawRanges,
  openArchiveRawRangeSource,
  packDirectoryToTarGz,
} = await import('./archive-content');
const { readArchiveIndex, resolveArchiveIndexPath } = await import('./archive-index');
const { readRawSizesCache } = await import('@/lib/dedup/raw-sizes');
const { buildRestoreSnapshot } = await import('./restore-snapshot');

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function waitForListingReady(
  historyId: string,
  params: { path?: string; search?: string; limit?: number } = {}
) {
  for (let i = 0; i < 200; i += 1) {
    const result = await listHistoryFiles(historyId, params);
    if (result.status === 'ready') return result;
    if (result.status !== 'indexing') {
      throw new Error(`unexpected listing state: ${result.status}`);
    }
    await Bun.sleep(25);
  }
  throw new Error('archive index did not become ready');
}

async function insertRun(options: {
  id: string;
  configId: string;
  name: string;
  sourcePath: string;
  destinationPath: string;
  artifactPath: string;
  artifactSha256?: string | null;
  enableDedup?: boolean;
  enableEncryption?: boolean;
  snapshot?: boolean;
}) {
  const now = new Date();
  await testDb.insert(backupConfigs).values({
    id: options.configId,
    name: options.name,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: options.sourcePath,
    destinationKind: 'local',
    destinationPath: options.destinationPath,
    enableDedup: options.enableDedup ?? false,
    enableEncryption: options.enableEncryption ?? false,
    schedule: '0 3 * * *',
    createdAt: now,
    updatedAt: now,
  });
  const snapshot = options.snapshot
    ? JSON.stringify(
        buildRestoreSnapshot({
          sourceKind: 'local',
          sourceType: 'path',
          sourcePath: options.sourcePath,
          destinationKind: 'local',
          destinationPath: options.destinationPath,
          enableDedup: options.enableDedup ?? false,
          enableEncryption: options.enableEncryption ?? false,
          enableVersioning: false,
        })
      )
    : null;
  await testDb.insert(backupHistory).values({
    id: options.id,
    configId: options.configId,
    status: 'success',
    startTime: now,
    endTime: now,
    artifactPath: options.artifactPath,
    artifactSha256: options.artifactSha256 ?? null,
    artifactRemoved: false,
    configSnapshot: snapshot,
  });
}

beforeAll(async () => {
  await runMigration();
});

afterEach(async () => {
  // nothing per-test; unique ids keep rows isolated
});

afterAll(async () => {
  mock.restore();
  const freshDb = await import(`../db/index.ts?real=${Date.now()}`);
  mock.module('@/lib/db', () => freshDb);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('file browser + selective restore for a tree artifact', () => {
  test('lists, searches, downloads and restores selected paths only', async () => {
    const caseDir = await tempDir();
    const sourceDir = path.join(caseDir, 'source');
    const treeDir = path.join(caseDir, 'backup-tree');
    const targetDir = path.join(caseDir, 'restore-target');
    await fs.mkdir(path.join(sourceDir, 'dir with spaces'), { recursive: true });
    await fs.mkdir(path.join(sourceDir, 'other'), { recursive: true });
    await fs.mkdir(treeDir, { recursive: true });
    const files: Record<string, string> = {
      'config.php': '<?php echo "ok"; ?>\n',
      'dir with spaces/a b.txt': 'spaces\n',
      'dir with spaces/line\nbreak.txt': 'newline\n',
      'other/unselected.txt': 'leave me alone\n',
    };
    for (const [rel, content] of Object.entries(files)) {
      const sourcePath = path.join(sourceDir, ...rel.split('/'));
      const treePath = path.join(treeDir, ...rel.split('/'));
      await fs.mkdir(path.dirname(treePath), { recursive: true });
      await fs.writeFile(sourcePath, content);
      await fs.writeFile(treePath, content);
    }
    await fs.symlink('/etc/passwd', path.join(treeDir, 'escape-link'));
    await fs.symlink('config.php', path.join(treeDir, 'internal-link'));
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'keep.txt'), 'untouched');

    await insertRun({
      id: 'h-tree',
      configId: 'cfg-tree',
      name: 'Tree backup',
      sourcePath: sourceDir,
      destinationPath: treeDir,
      artifactPath: treeDir,
    });

    // Root listing
    const root = await listHistoryFiles('h-tree');
    expect(root.status).toBe('ready');
    if (root.status !== 'ready') return;
    expect(root.entries.map((e) => e.name).sort()).toEqual(
      ['config.php', 'dir with spaces', 'escape-link', 'internal-link', 'other'].sort()
    );
    const link = root.entries.find((e) => e.name === 'escape-link')!;
    expect(link.type).toBe('symlink');
    expect(link.linkTarget).toBe('/etc/passwd');

    // Subdirectory listing + pagination
    const page1 = await listHistoryFiles('h-tree', {
      path: 'dir with spaces',
      limit: 1,
    });
    expect(page1.status).toBe('ready');
    if (page1.status !== 'ready') return;
    expect(page1.entries).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await listHistoryFiles('h-tree', {
      path: 'dir with spaces',
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.status).toBe('ready');
    if (page2.status !== 'ready') return;
    expect(page2.entries).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    expect([...page1.entries, ...page2.entries].map((e) => e.name).sort()).toEqual(
      ['a b.txt', 'line\nbreak.txt'].sort()
    );

    // Search finds names with spaces/newlines
    const search = await listHistoryFiles('h-tree', { search: 'line' });
    expect(search.status).toBe('ready');
    if (search.status === 'ready') {
      expect(search.entries.map((e) => e.path)).toEqual(['dir with spaces/line\nbreak.txt']);
    }

    // Download one file
    const fileDownload = await downloadHistoryFiles('h-tree', ['config.php']);
    expect(fileDownload.status).toBe('ready');
    if (fileDownload.status !== 'ready') return;
    expect(fileDownload.filename).toBe('config.php');
    expect((await streamToBuffer(fileDownload.stream)).toString()).toBe(files['config.php']);

    // Download multiple/folder as tar.gz
    const archiveDownload = await downloadHistoryFiles('h-tree', [
      'dir with spaces',
      'config.php',
    ]);
    expect(archiveDownload.status).toBe('ready');
    if (archiveDownload.status !== 'ready') return;
    expect(archiveDownload.filename).toEndWith('.tar.gz');
    const tarGz = await streamToBuffer(archiveDownload.stream);
    const extractDir = path.join(caseDir, 'download-extract');
    await fs.mkdir(extractDir, { recursive: true });
    const tgzPath = path.join(caseDir, 'download.tar.gz');
    await fs.writeFile(tgzPath, tarGz);
    await execFileAsync('tar', ['-xzf', tgzPath, '-C', extractDir]);
    expect(
      (await fs.readFile(path.join(extractDir, 'dir with spaces', 'a b.txt'))).toString()
    ).toBe('spaces\n');
    expect(
      (await fs.readFile(path.join(extractDir, 'config.php'))).toString()
    ).toBe(files['config.php']);
    await expect(fs.lstat(path.join(extractDir, 'escape-link'))).rejects.toThrow();

    // Explicitly selecting a symlink is refused instead of followed.
    await expect(downloadHistoryFiles('h-tree', ['escape-link'])).rejects.toThrow(/symlink/i);

    // Selective restore: only selected files are written, relative paths kept, others untouched
    const restored = await restorePathBackup('h-tree', {
      confirm: true,
      allowRetarget: true,
      targetPath: targetDir,
      includePaths: ['config.php', 'dir with spaces/a b.txt'],
    });
    expect(restored.log).toContain('Selective restore: 2 path(s)');
    expect(
      (await fs.readFile(path.join(targetDir, 'config.php'))).toString()
    ).toBe(files['config.php']);
    expect(
      (
        await fs.readFile(path.join(targetDir, 'dir with spaces', 'a b.txt'))
      ).toString()
    ).toBe('spaces\n');
    await expect(
      fs.stat(path.join(targetDir, 'other', 'unselected.txt'))
    ).rejects.toThrow();
    expect((await fs.readFile(path.join(targetDir, 'keep.txt'))).toString()).toBe('untouched');
    await expect(fs.lstat(path.join(targetDir, 'escape-link'))).rejects.toThrow();

    // A symlink selection is refused before touching the target.
    await expect(
      restorePathBackup('h-tree', {
        confirm: true,
        allowRetarget: true,
        targetPath: targetDir,
        includePaths: ['escape-link'],
      })
    ).rejects.toThrow(/symlink/i);

    // Missing selection fails before touching the target
    const before = (await fs.readdir(targetDir)).sort();
    await expect(
      restorePathBackup('h-tree', {
        confirm: true,
        allowRetarget: true,
        targetPath: targetDir,
        includePaths: ['does-not-exist.txt'],
      })
    ).rejects.toThrow(/not found in backup/i);
    expect((await fs.readdir(targetDir)).sort()).toEqual(before);

    // Traversal selection is rejected
    await expect(
      restorePathBackup('h-tree', {
        confirm: true,
        allowRetarget: true,
        targetPath: targetDir,
        includePaths: ['../outside'],
      })
    ).rejects.toThrow(/\.\./);
  });
});

describe('file browser + selective restore for a non-deduplicated archive', () => {
  test('indexes sequentially, downloads a file, and restores a folder dropping escaping symlinks', async () => {
    const caseDir = await tempDir();
    const sourceDir = path.join(caseDir, 'source');
    const appDir = path.join(sourceDir, 'app');
    await fs.mkdir(path.join(appDir, 'sub'), { recursive: true });
    const small = Buffer.from('plain archive config\n');
    await fs.writeFile(path.join(appDir, 'config.php'), small);
    await fs.writeFile(path.join(appDir, 'sub', 'a.txt'), 'a\n');
    await fs.writeFile(path.join(appDir, 'big.bin'), Buffer.alloc(1024 * 1024, 7));
    await fs.symlink('/etc/passwd', path.join(appDir, 'sub', 'escape'));
    const tarPath = path.join(caseDir, 'app.tar.gz');
    await execFileAsync('tar', ['-czf', tarPath, '-C', sourceDir, 'app']);
    await fs.mkdir(path.join(caseDir, 'dest'), { recursive: true });
    await insertRun({
      id: 'h-plain-archive',
      configId: 'cfg-plain-archive',
      name: 'Plain archive',
      sourcePath: appDir,
      destinationPath: path.join(caseDir, 'dest'),
      artifactPath: tarPath,
      artifactSha256: null,
    });

    const first = await listHistoryFiles('h-plain-archive');
    expect(first.status).toBe('indexing');
    const root = await waitForListingReady('h-plain-archive');
    if (root.status !== 'ready') return;
    expect(root.entries.map((e) => e.name).sort()).toEqual(
      ['big.bin', 'config.php', 'sub'].sort()
    );
    const sub = await waitForListingReady('h-plain-archive', { path: 'sub' });
    if (sub.status !== 'ready') return;
    expect(sub.entries.map((e) => e.name).sort()).toEqual(['a.txt', 'escape'].sort());

    const download = await downloadHistoryFiles('h-plain-archive', ['config.php']);
    expect(download.status).toBe('ready');
    if (download.status !== 'ready') return;
    expect((await streamToBuffer(download.stream)).equals(small)).toBe(true);

    const targetDir = path.join(caseDir, 'restore-plain');
    await fs.mkdir(targetDir, { recursive: true });
    const restored = await restorePathBackup('h-plain-archive', {
      confirm: true,
      allowRetarget: true,
      targetPath: targetDir,
      includePaths: ['sub'],
    });
    expect(restored.log).toContain('Selective restore: 1 path(s)');
    expect((await fs.readFile(path.join(targetDir, 'sub', 'a.txt'))).toString()).toBe('a\n');
    await expect(fs.lstat(path.join(targetDir, 'sub', 'escape'))).rejects.toThrow();
    await expect(fs.stat(path.join(targetDir, 'config.php'))).rejects.toThrow();
    await expect(fs.stat(path.join(targetDir, 'big.bin'))).rejects.toThrow();
  });
});

async function buildDedupBackup(options: {
  caseDir: string;
  configId: string;
  historyId: string;
  encrypted: boolean;
  name: string;
}): Promise<{
  sourceDir: string;
  destDir: string;
  manifestPath: string;
  manifestSha: string;
  big: Buffer;
  small: Buffer;
}> {
  const sourceDir = path.join(options.caseDir, 'source');
  const appDir = path.join(sourceDir, 'app');
  await fs.mkdir(path.join(appDir, 'sub'), { recursive: true });
  const big = Buffer.alloc(2 * 1024 * 1024);
  let state = 0x9e3779b9;
  for (let i = 0; i < big.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    big[i] = state & 0xff;
  }
  const small = Buffer.from('<?php return 42; ?>\n');
  await fs.writeFile(path.join(appDir, 'big.bin'), big);
  await fs.writeFile(path.join(appDir, 'config.php'), small);
  await fs.writeFile(path.join(appDir, 'sub', 'notes.txt'), 'notes\n');
  await fs.symlink('../../outside', path.join(appDir, 'escape'));

  const tarPath = path.join(options.caseDir, 'app.tar.gz');
  await execFileAsync('tar', ['-czf', tarPath, '-C', sourceDir, 'app']);

  const destDir = path.join(options.caseDir, 'dest');
  await fs.mkdir(destDir, { recursive: true });
  const store = createLocalChunkStore({ baseDir: destDir });

  let encryption: { recipients: string[]; chunkKey: Buffer } | null = null;
  if (options.encrypted) {
    const { identity, recipient } = await generateAgeKeyPair();
    await testDb.insert(ageKeys).values({
      id: `key-${options.configId}`,
      label: 'test key',
      identity,
      recipient,
      status: 'active',
      exportAcknowledgedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    encryption = {
      recipients: [recipient],
      chunkKey: deriveChunkKey(identity, options.configId, [recipient]),
    };
  }

  const landed = await landChunkedArtifact({
    localFilePath: tarPath,
    archiveName: 'app.tar.gz',
    store,
    manifestRelPath: 'app.tar.gz.chunks.json',
    encryption,
    identities: undefined,
  });
  const manifestPath = path.join(destDir, 'app.tar.gz.chunks.json');
  await insertRun({
    id: options.historyId,
    configId: options.configId,
    name: options.name,
    sourcePath: appDir,
    destinationPath: destDir,
    artifactPath: manifestPath,
    artifactSha256: landed.manifestSha256,
    enableDedup: true,
    enableEncryption: options.encrypted,
  });
  return { sourceDir, destDir, manifestPath, manifestSha: landed.manifestSha256, big, small };
}

describe('file browser + selective restore for a deduplicated archive', () => {
  test('indexes on demand, lists, downloads and restores a small file without touching the rest', async () => {
    const caseDir = await tempDir();
    const backup = await buildDedupBackup({
      caseDir,
      configId: 'cfg-dedup',
      historyId: 'h-dedup',
      encrypted: false,
      name: 'Dedup path',
    });
    // Raw sizes were captured at landing.
    const raws = await readRawSizesCache(backup.manifestSha);
    expect(raws).not.toBeNull();

    const first = await listHistoryFiles('h-dedup');
    expect(first.status).toBe('indexing');
    const root = await waitForListingReady('h-dedup');
    if (root.status !== 'ready') return;
    expect(root.entries.map((e) => e.name).sort()).toEqual(
      ['big.bin', 'config.php', 'escape', 'sub'].sort()
    );
    expect(root.entries.find((e) => e.name === 'sub')!.type).toBe('dir');
    expect(resolveArchiveIndexPath('h-dedup')).toBeTruthy();

    const indexRead = await readArchiveIndex('h-dedup');
    expect(indexRead.status).toBe('ok');

    const search = await waitForListingReady('h-dedup', { search: 'config' });
    if (search.status !== 'ready') return;
    expect(search.entries.map((e) => e.path)).toEqual(['config.php']);

    const sub = await waitForListingReady('h-dedup', { path: 'sub' });
    if (sub.status !== 'ready') return;
    expect(sub.entries.map((e) => e.path)).toEqual(['sub/notes.txt']);

    // Single small file download
    const fileDownload = await downloadHistoryFiles('h-dedup', ['config.php']);
    expect(fileDownload.status).toBe('ready');
    if (fileDownload.status !== 'ready') return;
    expect((await streamToBuffer(fileDownload.stream)).equals(backup.small)).toBe(true);

    // Folder selection tar.gz excludes the big file
    const folderDownload = await downloadHistoryFiles('h-dedup', ['sub', 'config.php']);
    expect(folderDownload.status).toBe('ready');
    if (folderDownload.status !== 'ready') return;
    const tarPath = path.join(caseDir, 'folder.tar.gz');
    await fs.writeFile(tarPath, await streamToBuffer(folderDownload.stream));
    const listing = await execFileAsync('tar', ['-tzf', tarPath]);
    expect(listing.stdout).toContain('sub/notes.txt');
    expect(listing.stdout).toContain('config.php');
    expect(listing.stdout).not.toContain('big.bin');

    // Selective restore to an existing directory: only selected files are overwritten
    const targetDir = path.join(caseDir, 'restore');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'config.php'), 'old');
    await fs.writeFile(path.join(targetDir, 'keep.txt'), 'keep');
    const restored = await restorePathBackup('h-dedup', {
      confirm: true,
      allowRetarget: true,
      targetPath: targetDir,
      includePaths: ['config.php'],
    });
    expect(restored.log).toContain('Selective restore: 1 path(s)');
    expect((await fs.readFile(path.join(targetDir, 'config.php'))).equals(backup.small)).toBe(true);
    expect((await fs.readFile(path.join(targetDir, 'keep.txt'))).toString()).toBe('keep');
    await expect(fs.stat(path.join(targetDir, 'big.bin'))).rejects.toThrow();

    // Missing path fails before touching target
    await expect(
      restorePathBackup('h-dedup', {
        confirm: true,
        allowRetarget: true,
        targetPath: targetDir,
        includePaths: ['missing.php'],
      })
    ).rejects.toThrow(/not found in backup/i);
    expect((await fs.readFile(path.join(targetDir, 'config.php'))).equals(backup.small)).toBe(true);
  });

  test('non-UTF-8 member names stay byte-exact through dedup selective restore', async () => {
    const caseDir = await tempDir();
    const sourceDir = path.join(caseDir, 'source');
    const appDir = path.join(sourceDir, 'app');
    await fs.mkdir(appDir, { recursive: true });
    const rawName = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff]), Buffer.from('.txt')]);
    const rawPath = Buffer.concat([Buffer.from(`${appDir}/`, 'utf8'), rawName]);
    await fs.writeFile(rawPath, 'raw-bytes-name\n');
    await fs.writeFile(path.join(appDir, 'plain.txt'), 'plain\n');
    const tarPath = path.join(caseDir, 'app.tar.gz');
    await execFileAsync('tar', ['-czf', tarPath, '-C', sourceDir, 'app']);
    const destDir = path.join(caseDir, 'dest');
    await fs.mkdir(destDir, { recursive: true });
    const store = createLocalChunkStore({ baseDir: destDir });
    const landed = await landChunkedArtifact({
      localFilePath: tarPath,
      archiveName: 'app.tar.gz',
      store,
      manifestRelPath: 'app.tar.gz.chunks.json',
      encryption: null,
    });
    const manifestPath = path.join(destDir, 'app.tar.gz.chunks.json');
    await insertRun({
      id: 'h-nonutf8',
      configId: 'cfg-nonutf8',
      name: 'Non UTF8',
      sourcePath: appDir,
      destinationPath: destDir,
      artifactPath: manifestPath,
      artifactSha256: landed.manifestSha256,
      enableDedup: true,
    });
    const ready = await waitForListingReady('h-nonutf8');
    if (ready.status !== 'ready') return;
    const entry = ready.entries.find((item) => item.name.startsWith('bad-'))!;
    expect(entry).toBeTruthy();
    const targetDir = path.join(caseDir, 'restore');
    await fs.mkdir(targetDir, { recursive: true });
    await restorePathBackup('h-nonutf8', {
      confirm: true,
      allowRetarget: true,
      targetPath: targetDir,
      includePaths: [entry.path],
    });
    const names = await fs.readdir(targetDir, { encoding: 'buffer' });
    expect(names.map((name) => name.toString('hex'))).toContain(rawName.toString('hex'));
    const restoredPath = Buffer.concat([Buffer.from(`${targetDir}/`, 'utf8'), rawName]);
    expect((await fs.readFile(restoredPath)).toString()).toBe('raw-bytes-name\n');

    // Folder/multi-selection tar.gz download preserves the raw member name too.
    const archiveDownload = await downloadHistoryFiles('h-nonutf8', [entry.path, 'plain.txt']);
    expect(archiveDownload.status).toBe('ready');
    if (archiveDownload.status !== 'ready') return;
    const downloadTar = path.join(caseDir, 'nonutf8-download.tar.gz');
    await fs.writeFile(downloadTar, await streamToBuffer(archiveDownload.stream));
    const extracted = path.join(caseDir, 'nonutf8-download-extract');
    await fs.mkdir(extracted, { recursive: true });
    await execFileAsync('tar', ['-xzf', downloadTar, '-C', extracted]);
    const downloadedNames = await fs.readdir(extracted, { encoding: 'buffer' });
    expect(downloadedNames.map((name) => name.toString('hex'))).toContain(
      rawName.toString('hex')
    );
  });

  test('encrypted dedup archive works through the vault and rejects corrupt chunks before writing', async () => {
    const caseDir = await tempDir();
    const backup = await buildDedupBackup({
      caseDir,
      configId: 'cfg-dedup-enc',
      historyId: 'h-dedup-enc',
      encrypted: true,
      name: 'Encrypted dedup path',
    });
    const first = await listHistoryFiles('h-dedup-enc');
    expect(first.status).toBe('indexing');
    const root = await waitForListingReady('h-dedup-enc');
    if (root.status !== 'ready') return;
    expect(root.entries.some((e) => e.name === 'config.php')).toBe(true);

    const targetDir = path.join(caseDir, 'restore-enc');
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(path.join(targetDir, 'sentinel.txt'), 'sentinel');
    const restored = await restorePathBackup('h-dedup-enc', {
      confirm: true,
      allowRetarget: true,
      targetPath: targetDir,
      includePaths: ['sub/notes.txt'],
    });
    expect(restored.log).toContain('Selective restore: 1 path(s)');
    expect(
      (await fs.readFile(path.join(targetDir, 'sub', 'notes.txt'))).toString()
    ).toBe('notes\n');
    await expect(fs.stat(path.join(targetDir, 'config.php'))).rejects.toThrow();

    // Corrupt the chunk store: restore must fail before touching the target.
    const packsDir = path.join(backup.destDir, '.lazybackup-chunks', 'packs');
    const packNames = await fs.readdir(packsDir);
    for (const name of packNames) {
      const full = path.join(packsDir, name);
      const bytes = await fs.readFile(full);
      bytes.fill(0x42, 0, Math.min(bytes.length, 32));
      await fs.writeFile(full, bytes);
    }
    const target2 = path.join(caseDir, 'restore-corrupt');
    await fs.mkdir(target2, { recursive: true });
    await fs.writeFile(path.join(target2, 'sentinel.txt'), 'still-here');
    await expect(
      restorePathBackup('h-dedup-enc', {
        confirm: true,
        allowRetarget: true,
        targetPath: target2,
        includePaths: ['config.php'],
      })
    ).rejects.toThrow(/integrity check failed|decrypt|gzip|unexpected end/i);
    expect((await fs.readdir(target2)).sort()).toEqual(['sentinel.txt']);
    expect((await fs.readFile(path.join(target2, 'sentinel.txt'))).toString()).toBe('still-here');
  });
});

describe('volume selection staging', () => {
  test('stages selected entries, rejects escaping symlinks, and packs a valid tar.gz', async () => {
    const caseDir = await tempDir();
    const sourceDir = path.join(caseDir, 'source');
    const appDir = path.join(sourceDir, 'app');
    await fs.mkdir(appDir, { recursive: true });
    await fs.writeFile(path.join(appDir, 'keep.txt'), 'keep\n');
    await fs.symlink('/etc/passwd', path.join(appDir, 'escape'));
    await fs.writeFile(path.join(appDir, 'other.txt'), 'other\n');
    const tarPath = path.join(caseDir, 'app.tar.gz');
    await execFileAsync('tar', ['-czf', tarPath, '-C', appDir, '.']);
    const destDir = path.join(caseDir, 'dest');
    await fs.mkdir(destDir, { recursive: true });
    const store = createLocalChunkStore({ baseDir: destDir });
    const landed = await landChunkedArtifact({
      localFilePath: tarPath,
      archiveName: 'app.tar.gz',
      store,
      manifestRelPath: 'app.tar.gz.chunks.json',
      encryption: null,
    });
    const manifestPath = path.join(destDir, 'app.tar.gz.chunks.json');
    await insertRun({
      id: 'h-vol',
      configId: 'cfg-vol',
      name: 'Volume archive',
      sourcePath: sourceDir,
      destinationPath: destDir,
      artifactPath: manifestPath,
      artifactSha256: landed.manifestSha256,
      enableDedup: true,
    });
    const ready = await waitForListingReady('h-vol');
    if (ready.status !== 'ready') return;
    const { openContextArchiveHandle, resolveFileBrowserContext } = await import('./file-browser');
    const ctx = await resolveFileBrowserContext('h-vol');
    const handle = await openContextArchiveHandle(ctx);
    try {
      const raw = await openArchiveRawRangeSource(handle);
      try {
        const staged = await stageArchiveSelectionFromRawRanges({
          historyId: 'h-vol',
          artifactPath: ctx.artifactPath,
          artifactSha256: ctx.artifactSha256,
          sourceType: 'docker_volume',
          candidateRootName: 'app',
          includePaths: ['keep.txt'],
          mode: 'volume',
          rawSource: raw,
        });
        expect(staged.files).toBe(1);
        expect((await fs.readFile(path.join(staged.treeDir, 'keep.txt'))).toString()).toBe('keep\n');
        const out = path.join(caseDir, 'selection.tar.gz');
        await packDirectoryToTarGz(staged.treeDir, out);
        const list = await execFileAsync('tar', ['-tzf', out]);
        expect(list.stdout).toContain('keep.txt');
        expect(list.stdout).not.toContain('other.txt');
        await fs.rm(staged.treeDir, { recursive: true, force: true });
      } finally {
        await raw.close();
      }
    } finally {
      await handle.cleanup();
    }

    // Escaping symlink is rejected in volume mode.
    const handle2 = await openContextArchiveHandle(ctx);
    try {
      const raw = await openArchiveRawRangeSource(handle2);
      try {
        await expect(
          stageArchiveSelectionFromRawRanges({
            historyId: 'h-vol',
            artifactPath: ctx.artifactPath,
            artifactSha256: ctx.artifactSha256,
            sourceType: 'docker_volume',
            candidateRootName: 'app',
            includePaths: ['escape'],
            mode: 'volume',
            rawSource: raw,
          })
        ).rejects.toThrow(/symlink/i);
      } finally {
        await raw.close();
      }
    } finally {
      await handle2.cleanup();
    }
  });
});
