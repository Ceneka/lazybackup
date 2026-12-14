import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { ensureSshTempDir, resetSshTempDirCacheForTests } from './temp-dir';

describe('ensureSshTempDir', () => {
  let root: string;
  const previous = process.env.SSH_KEYS_PATH;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-tempdir-test-'));
    process.env.SSH_KEYS_PATH = root;
    resetSshTempDirCacheForTests();
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.SSH_KEYS_PATH;
    else process.env.SSH_KEYS_PATH = previous;
    resetSshTempDirCacheForTests();
    await fs.rm(root, { recursive: true, force: true });
  });

  test('concurrent callers never fail and leave no probe files', async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => ensureSshTempDir())
    );
    const expected = path.join(root, 'lazybackup-tmp');
    expect(new Set(results)).toEqual(new Set([expected]));
    expect(await fs.readdir(expected)).toEqual([]);
    const stat = await fs.stat(expected);
    expect(stat.mode & 0o777).toBe(0o700);
  });

  test('concurrent callers after a cache reset still succeed', async () => {
    await ensureSshTempDir();
    const batches = await Promise.all(
      Array.from({ length: 20 }, async () => {
        resetSshTempDirCacheForTests();
        return ensureSshTempDir();
      })
    );
    expect(batches.every((dir) => dir === path.join(root, 'lazybackup-tmp'))).toBe(true);
  });

  test('recreates the directory when it disappears', async () => {
    const dir = await ensureSshTempDir();
    await fs.rm(dir, { recursive: true, force: true });
    expect(await ensureSshTempDir()).toBe(dir);
    expect((await fs.stat(dir)).isDirectory()).toBe(true);
  });

  test('restores mode 0700 when it was loosened', async () => {
    const dir = await ensureSshTempDir();
    await fs.chmod(dir, 0o755);
    await ensureSshTempDir();
    expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
  });
});
