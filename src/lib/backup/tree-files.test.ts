import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  buildSshListDirectoryCommand,
  listLocalTreeDirectory,
  normalizeTreeRequestPath,
  parseSshDirectoryListing,
  runRsyncSelected,
  searchTree,
} from './tree-files';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tree-files-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('tree path normalization', () => {
  test('normalizes and rejects traversal, absolute paths, NUL and backslash', () => {
    expect(normalizeTreeRequestPath('./a//b/')).toBe('a/b');
    expect(normalizeTreeRequestPath('')).toBe('');
    expect(() => normalizeTreeRequestPath('../x')).toThrow(/\.\./);
    expect(() => normalizeTreeRequestPath('/etc/passwd')).toThrow(/relative/);
    expect(() => normalizeTreeRequestPath('a\0b')).toThrow(/NUL/);
    expect(() => normalizeTreeRequestPath('a\\b')).toThrow(/backslash/);
  });
});

describe('SSH directory listing', () => {
  test('parses NUL-separated fields and runs the shell command locally', async () => {
    const root = await tempDir();
    await fs.mkdir(path.join(root, 'sub dir'), { recursive: true });
    await fs.writeFile(path.join(root, 'a b.txt'), 'hello');
    await fs.writeFile(path.join(root, 'line\nbreak.txt'), 'x');
    await fs.symlink('a b.txt', path.join(root, 'link'));

    for (const fallback of [false, true]) {
      const command = buildSshListDirectoryCommand(root, '', fallback);
      const { stdout } = await execFileAsync('sh', ['-c', command]);
      const entries = parseSshDirectoryListing(stdout, '');
      expect(entries.map((entry) => entry.name).sort()).toEqual(
        ['a b.txt', 'line\nbreak.txt', 'link', 'sub dir'].sort()
      );
      const link = entries.find((entry) => entry.name === 'link')!;
      expect(link.type).toBe('symlink');
      expect(link.linkTarget).toBe('a b.txt');
      expect(entries.find((entry) => entry.name === 'sub dir')!.type).toBe('dir');
      expect(entries.find((entry) => entry.name === 'a b.txt')!.size).toBe(5);
    }
  });
});

describe('local tree listing and search', () => {
  test('lists one directory without following symlinks and searches with limits', async () => {
    const root = await tempDir();
    await fs.mkdir(path.join(root, 'dir'), { recursive: true });
    await fs.writeFile(path.join(root, 'dir', 'needle.txt'), 'needle');
    await fs.writeFile(path.join(root, 'other.txt'), 'other');
    await fs.symlink('/etc/passwd', path.join(root, 'escape'));

    const entries = await listLocalTreeDirectory(root, '');
    expect(entries.find((entry) => entry.name === 'escape')!.type).toBe('symlink');
    await expect(listLocalTreeDirectory(root, 'escape')).rejects.toThrow(/symlink/i);
    await expect(listLocalTreeDirectory(root, 'missing')).rejects.toThrow(/not found/i);

    const found = await searchTree({ kind: 'local', root }, '', 'needle', 50);
    expect(found.entries.map((entry) => entry.path)).toEqual(['dir/needle.txt']);
    expect(found.truncated).toBe(false);

    const limited = await searchTree({ kind: 'local', root }, '', '.txt', 1);
    expect(limited.entries).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  test('runRsyncSelected copies only listed paths with NUL-safe names and relative paths', async () => {
    const base = await tempDir();
    const source = path.join(base, 'source');
    const dest = path.join(base, 'dest');
    await fs.mkdir(path.join(source, 'folder with spaces'), { recursive: true });
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(source, 'folder with spaces', 'a\nb.txt'), 'content');
    await fs.writeFile(path.join(source, 'skip.txt'), 'skip');
    await runRsyncSelected({
      sourcePath: source,
      destinationPath: dest,
      paths: ['folder with spaces', 'folder with spaces/a\nb.txt'],
    });
    expect(
      (await fs.readFile(path.join(dest, 'folder with spaces', 'a\nb.txt'))).toString()
    ).toBe('content');
    await expect(fs.stat(path.join(dest, 'skip.txt'))).rejects.toThrow();
  });
});
