import { afterAll, describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { buildRsyncArgv } from '@/lib/ssh/rsync';
import { combineBackupLog } from '../log-format';
import { parseRsyncOutput } from '@/lib/utils/rsync-parser';
import { buildRemoteTreeCheckCommand, compareRunCounts, testLocalPathTree } from './tree';
import { vanishedFilesWarning } from '@/lib/ssh/rsync-output';

const execFileAsync = promisify(execFile);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-tree-test-'));
const HAS_RSYNC = await execFileAsync('rsync', ['--version'])
  .then(() => true)
  .catch(() => false);

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function runRsync(
  source: string,
  destination: string,
  options: { linkDest?: string } = {}
): Promise<{ stdout: string; stderr: string }> {
  const sourceArg = source.endsWith('/') ? source : `${source}/`;
  const argv = buildRsyncArgv({
    sourcePath: sourceArg,
    destinationPath: destination,
    linkDest: options.linkDest ?? null,
  });
  const result = await execFileAsync('rsync', argv, { maxBuffer: 16 * 1024 * 1024 });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

function runCounts(stdout: string) {
  const parsed = parseRsyncOutput(stdout);
  return { expectedFileCount: parsed.fileCount, expectedTotalSize: parsed.totalSize };
}

describe('path tree comparison rules', () => {
  test('SCP fallback counts regular files only', () => {
    const log = 'SCP Backup Summary:\nNumber of files: 2\nTotal file size: 10\nTotal transferred file size: 10';
    const ok = compareRunCounts({
      files: 2,
      dirs: 1,
      symlinks: 0,
      bytes: 10,
      expectedFileCount: 2,
      expectedTotalSize: 10,
      logOutput: log,
      destinationKind: 'local',
    });
    expect(ok.compared).toBe(true);
    expect(ok.note).toContain('counts match run history');

    expect(() =>
      compareRunCounts({
        files: 1,
        dirs: 0,
        symlinks: 0,
        bytes: 5,
        expectedFileCount: 2,
        expectedTotalSize: 10,
        logOutput: log,
        destinationKind: 'local',
      })
    ).toThrow(/file count mismatch/);
  });

  test('files that vanished during the backup are expected to be missing, and only those', () => {
    const log = [
      'Number of files: 6 (reg: 4, dir: 1, link: 1)',
      'Total file size: 1,000 bytes',
      vanishedFilesWarning({ count: 2, names: ['a', 'b'] }),
    ].join('\n');
    const check = (files: number) =>
      compareRunCounts({
        files,
        dirs: 0,
        symlinks: 1,
        bytes: 10,
        expectedFileCount: 6,
        expectedTotalSize: 1000,
        logOutput: log,
        destinationKind: 'local',
      });
    expect(check(2).note).toContain('2 fewer than recorded; explained by files that vanished');
    expect(() => check(1)).toThrow(/1 missing after accounting for .* 2 file\(s\) that vanished/);
  });

  test('the check on a server reads files whose names have spaces', async () => {
    const tree = path.join(root, 'spaces $(x) here');
    await fs.mkdir(path.join(tree, 'my docs'), { recursive: true });
    await fs.writeFile(path.join(tree, 'my docs', 'a  b.txt'), '12345');
    await fs.writeFile(path.join(tree, 'back\\slash `id` $HOME'), '678');
    await fs.writeFile(path.join(tree, 'two\nlines'), '9');
    const { stdout } = await execFileAsync('sh', ['-c', buildRemoteTreeCheckCommand(tree)]);
    expect(stdout).toContain('dirs=1 links=0 linkbytes=0 bytes=9 sample_files=2 sample_bytes=8');
  });

  test('S3 trees allow extra objects, fail on missing ones and use S3 regular-file counts', () => {
    const log = [
      'Local source: /srv/data',
      'S3: s3://bucket/backups/x',
      'Files: 2',
      'Total size: 10 bytes',
      'WARNING: 1 symlink(s) were not uploaded because S3 cannot store symlinks:',
      '- link',
    ].join('\n');
    const extra = compareRunCounts({
      files: 3,
      dirs: 0,
      symlinks: 0,
      bytes: 15,
      expectedFileCount: 2,
      expectedTotalSize: 10,
      logOutput: log,
      destinationKind: 's3',
    });
    expect(extra.compared).toBe(true);
    expect(extra.note).toContain(
      'more than the last run recorded; files deleted at the source are kept'
    );

    expect(() =>
      compareRunCounts({
        files: 1,
        dirs: 0,
        symlinks: 0,
        bytes: 5,
        expectedFileCount: 2,
        expectedTotalSize: 10,
        logOutput: log,
        destinationKind: 's3',
      })
    ).toThrow(/file count mismatch/);

    expect(() =>
      compareRunCounts({
        files: 2,
        dirs: 0,
        symlinks: 0,
        bytes: 8,
        expectedFileCount: 2,
        expectedTotalSize: 10,
        logOutput: log,
        destinationKind: 's3',
      })
    ).toThrow(/size mismatch/);
  });

  test('file retention skips count comparison but an empty tree still fails', () => {
    const ok = compareRunCounts({
      files: 1,
      dirs: 0,
      symlinks: 0,
      bytes: 5,
      expectedFileCount: 5,
      expectedTotalSize: 100,
      enableFileRetention: true,
    });
    expect(ok.compared).toBe(false);
    expect(ok.note).toContain('file retention is enabled');

    expect(() =>
      compareRunCounts({
        files: 0,
        dirs: 0,
        symlinks: 0,
        bytes: 0,
        expectedFileCount: 5,
        expectedTotalSize: 100,
        enableFileRetention: true,
      })
    ).toThrow(/empty/);
  });
});

describe('path tree restore tests with real rsync', () => {
  test.skipIf(!HAS_RSYNC)('accepts files deleted at the source kept by a mirror', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'deleted-'));
    const source = path.join(dir, 'source');
    const dest = path.join(dir, 'dest');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'keep.txt'), 'keep');
    await fs.writeFile(path.join(source, 'gone.txt'), 'gone');
    await runRsync(source, dest);

    // A second mirror run (deleteExtraneous=false) leaves the deleted file in
    // place while its history only records the remaining one.
    await fs.unlink(path.join(source, 'gone.txt'));
    const backup = await runRsync(source, dest);
    const logOutput = combineBackupLog('', backup.stdout, 'rsync', '', backup.stderr);
    const result = await testLocalPathTree({
      root: dest,
      ...runCounts(backup.stdout),
      logOutput,
      destinationKind: 'local',
    });
    expect(result.files).toBe(2);
    expect(result.bytes).toBe(8);
    expect(result.note).toContain(
      '1 more than the last run recorded; files deleted at the source are kept'
    );
  });

  test.skipIf(!HAS_RSYNC)('explains skipped external symlinks but still fails on missing files', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'symlink-'));
    const source = path.join(dir, 'source');
    const dest = path.join(dir, 'dest');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'a.txt'), 'hello');
    await fs.writeFile(path.join(source, 'b.txt'), 'world');
    await fs.symlink('/etc/passwd', path.join(source, 'leak'));
    const backup = await runRsync(source, dest);
    expect(backup.stdout).toContain('ignoring unsafe symlink "leak"');
    const logOutput = combineBackupLog('', backup.stdout, 'rsync', '', backup.stderr);

    const result = await testLocalPathTree({
      root: dest,
      ...runCounts(backup.stdout),
      logOutput,
      destinationKind: 'local',
    });
    expect(result.files).toBe(2);
    expect(result.symlinks).toBe(0);
    expect(result.note).toContain('explained by skipped symlinks');

    await fs.unlink(path.join(dest, 'b.txt'));
    await expect(
      testLocalPathTree({
        root: dest,
        ...runCounts(backup.stdout),
        logOutput,
        destinationKind: 'local',
      })
    ).rejects.toThrow(/file count mismatch/);
  });

  test.skipIf(!HAS_RSYNC)('counts hard links as separate regular files', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'hardlink-'));
    const source = path.join(dir, 'source');
    const dest = path.join(dir, 'dest');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'a.txt'), 'shared');
    await fs.link(path.join(source, 'a.txt'), path.join(source, 'hard.txt'));
    const backup = await runRsync(source, dest);
    const logOutput = combineBackupLog('', backup.stdout, 'rsync', '', backup.stderr);
    const result = await testLocalPathTree({
      root: dest,
      ...runCounts(backup.stdout),
      logOutput,
      destinationKind: 'local',
    });
    expect(result.files).toBe(2);
    expect(result.bytes).toBe(12);
    expect(result.comparedRunCounts).toBe(true);
  });

  test.skipIf(!HAS_RSYNC)('accepts a version written with --link-dest', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'linkdest-'));
    const source = path.join(dir, 'source');
    const v1 = path.join(dir, '2026-01-01_00-00-00');
    const v2 = path.join(dir, '2026-01-02_00-00-00');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'a.txt'), 'same');
    await runRsync(source, v1);
    await fs.writeFile(path.join(source, 'b.txt'), 'new file');
    const second = await runRsync(source, v2, { linkDest: '../2026-01-01_00-00-00' });
    const logOutput = combineBackupLog('', second.stdout, 'rsync', '', second.stderr);
    const result = await testLocalPathTree({
      root: v2,
      ...runCounts(second.stdout),
      logOutput,
      destinationKind: 'local',
    });
    expect(result.files).toBe(2);
    expect(result.bytes).toBe(12);
    expect(result.comparedRunCounts).toBe(true);
    const firstStat = await fs.stat(path.join(v1, 'a.txt'));
    const secondStat = await fs.stat(path.join(v2, 'a.txt'));
    expect(secondStat.ino).toBe(firstStat.ino);
  });
});
