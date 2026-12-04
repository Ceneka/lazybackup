import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import path from 'path';
import { packFolder, relativeEntryPath, symlinkStaysInside } from './pack';
import { unsafeEntryReason } from './restore';
import { tempDir } from './harness';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

describe('path rules', () => {
  test('entry paths are normalized to plain relative paths', () => {
    expect(relativeEntryPath('./')).toBe('');
    expect(relativeEntryPath('.')).toBe('');
    expect(relativeEntryPath('./a/b/')).toBe('a/b');
    expect(relativeEntryPath('./x\\y')).toBe('x/y');
  });

  test('symlinks may only point inside the folder', () => {
    expect(symlinkStaysInside('link', 'target.txt')).toBe(true);
    expect(symlinkStaysInside('a/b/link', '../../c.txt')).toBe(true);
    expect(symlinkStaysInside('a/link', '../../outside')).toBe(false);
    expect(symlinkStaysInside('link', '/etc/passwd')).toBe(false);
    expect(symlinkStaysInside('link', '../escape')).toBe(false);
    expect(symlinkStaysInside('link', 'C:\\Windows')).toBe(false);
  });

  test('restore rejects absolute paths, parent paths, escaping links and devices', () => {
    expect(unsafeEntryReason('/etc/x', { type: 'File' })).toMatch(/absolute/);
    expect(unsafeEntryReason('./../x', { type: 'File' })).toMatch(/parent/);
    expect(unsafeEntryReason('./ok/../../x', { type: 'File' })).toMatch(/parent/);
    expect(unsafeEntryReason('./l', { type: 'SymbolicLink', linkpath: '../../x' })).toMatch(/outside/);
    expect(unsafeEntryReason('./l', { type: 'SymbolicLink', linkpath: 'a.txt' })).toBeNull();
    expect(unsafeEntryReason('./h', { type: 'Link', linkpath: '/abs' })).toMatch(/absolute/);
    expect(unsafeEntryReason('./p', { type: 'FIFOFile' })).toMatch(/device or pipe/);
    expect(unsafeEntryReason('./ok.txt', { type: 'File' })).toBeNull();
  });
});

describe('packFolder', () => {
  test('cuts the stream into parts of the requested size and reports the total', async () => {
    const root = await tempDir('lazybro-pack-src-');
    dirs.push(root);
    await fs.writeFile(path.join(root, 'blob'), crypto.getRandomValues(new Uint8Array(100_000)));
    const spool = await tempDir('lazybro-pack-spool-');
    dirs.push(spool);
    const parts: Array<{ n: number; plainBytes: number }> = [];
    const result = await packFolder({
      root,
      partBytes: 16 * 1024,
      spoolDir: spool,
      spoolPrefix: 'v',
      onPart: async (part) => {
        const bytes = await fs.readFile(part.plainPath);
        expect(bytes.byteLength).toBe(part.plainBytes);
        expect(part.plainBytes).toBeLessThanOrEqual(16 * 1024);
        parts.push({ n: part.n, plainBytes: part.plainBytes });
      },
    });
    expect(parts.map((p) => p.n)).toEqual(parts.map((_, i) => i + 1));
    expect(parts.slice(0, -1).every((p) => p.plainBytes === 16 * 1024)).toBe(true);
    expect(parts.reduce((sum, p) => sum + p.plainBytes, 0)).toBe(result.plainBytes);
    expect(result.partCount).toBe(parts.length);
    expect(result.tarSha256).toMatch(/^[0-9a-f]{64}$/);
    // Nothing is left behind in the spool.
    expect(await fs.readdir(spool)).toEqual([]);
  });

  test('skips unreadable files, outside links and special files with a note', async () => {
    const root = await tempDir('lazybro-pack-skip-');
    dirs.push(root);
    await fs.writeFile(path.join(root, 'keep.txt'), 'keep');
    await fs.symlink('/etc/hostname', path.join(root, 'outside-link'));
    await fs.symlink('keep.txt', path.join(root, 'inside-link'));
    const fifo = path.join(root, 'pipe');
    const made = Bun.spawnSync(['mkfifo', fifo]);
    const spool = await tempDir('lazybro-pack-skip-spool-');
    dirs.push(spool);
    const skipped: string[] = [];
    await packFolder({
      root,
      partBytes: 64 * 1024,
      spoolDir: spool,
      spoolPrefix: 's',
      onPart: async () => {},
      onSkip: (rel, reason) => skipped.push(`${rel}: ${reason}`),
    });
    expect(skipped.some((line) => line.startsWith('outside-link: link points outside'))).toBe(true);
    if (made.exitCode === 0) {
      expect(skipped.some((line) => line.startsWith('pipe: not a regular file'))).toBe(true);
    }
  });

  test('refuses a part size below the minimum', async () => {
    const root = await tempDir('lazybro-pack-min-');
    dirs.push(root);
    await expect(
      packFolder({ root, partBytes: 10, spoolDir: root, spoolPrefix: 'x', onPart: async () => {} })
    ).rejects.toThrow(/at least 1024/);
  });
});
