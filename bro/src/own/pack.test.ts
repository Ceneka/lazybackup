import { afterEach, describe, expect, test } from 'bun:test';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import * as tar from 'tar';
import { packFolder, relativeEntryPath, symlinkStaysInside } from './pack';
import { unsafeEntryReason } from './restore';
import { tempDir } from './harness';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await fs.rm(dirs.pop()!, { recursive: true, force: true });
});

/** Open file descriptors of this process, or null where /proc is not available. */
function openFds(): number | null {
  try {
    return fsSync.readdirSync('/proc/self/fd').length;
  } catch {
    return null;
  }
}
const fdTest = openFds() === null ? test.skip : test;

/** Entry paths and types of a packed archive (parts concatenated, gunzipped). */
async function archiveEntries(parts: Uint8Array[]): Promise<Array<{ path: string; type: string }>> {
  const tarBytes = zlib.gunzipSync(Buffer.concat(parts));
  const entries: Array<{ path: string; type: string }> = [];
  await new Promise<void>((resolve, reject) => {
    const parser = tar.t({
      onReadEntry: (entry) => {
        entries.push({ path: entry.path, type: entry.type ?? '' });
        entry.resume();
      },
    });
    parser.on('end', () => resolve());
    parser.on('error', reject);
    parser.end(tarBytes);
  });
  return entries;
}

async function sourceWith(files: Record<string, number>): Promise<string> {
  const root = await tempDir('lazybro-pack-files-');
  dirs.push(root);
  for (const [name, size] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), crypto.getRandomValues(new Uint8Array(size)));
  }
  return root;
}

async function spoolDir(): Promise<string> {
  const spool = await tempDir('lazybro-pack-spool-');
  dirs.push(spool);
  return spool;
}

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
    const spool = await spoolDir();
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

  test('reports the uncompressed tar size, which is whole 512-byte blocks', async () => {
    const root = await sourceWith({ 'a.bin': 70_000, 'nested/b.bin': 3 });
    const spool = await spoolDir();
    const parts: Buffer[] = [];
    const result = await packFolder({
      root,
      partBytes: 16 * 1024,
      spoolDir: spool,
      spoolPrefix: 'v',
      onPart: async (part) => {
        parts.push(await fs.readFile(part.plainPath));
      },
    });
    const tarStream = zlib.gunzipSync(Buffer.concat(parts));
    expect(result.tarBytes).toBe(tarStream.byteLength);
    expect(result.tarBytes % 512).toBe(0);
    expect(result.tarBytes).toBeGreaterThan(70_000);
  });

  test('skips unreadable files, outside links and special files with a note', async () => {
    const root = await tempDir('lazybro-pack-skip-');
    dirs.push(root);
    await fs.writeFile(path.join(root, 'keep.txt'), 'keep');
    await fs.symlink('/etc/hostname', path.join(root, 'outside-link'));
    await fs.symlink('keep.txt', path.join(root, 'inside-link'));
    const fifo = path.join(root, 'pipe');
    const made = Bun.spawnSync(['mkfifo', fifo]);
    const spool = await spoolDir();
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

  test('a file that vanishes mid-pack is skipped with a note and the pack still finishes', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}.bin`);
    const root = await sourceWith(Object.fromEntries(names.map((name) => [name, 3000])));
    const parts: Uint8Array[] = [];
    const skipped: string[] = [];
    let deleted = false;
    const result = await packFolder({
      root,
      partBytes: 1024,
      spoolDir: await spoolDir(),
      spoolPrefix: 'v',
      onPart: async (part) => {
        parts.push(new Uint8Array(await fs.readFile(part.plainPath)));
        if (!deleted) {
          // The walk has listed every name but has not reached the later ones yet.
          deleted = true;
          for (const name of names.slice(20)) await fs.rm(path.join(root, name), { force: true });
        }
      },
      onSkip: (rel, reason) => skipped.push(`${rel}: ${reason}`),
    });
    expect(deleted).toBe(true);
    expect(skipped.length).toBeGreaterThan(0);
    expect(skipped.every((line) => line.endsWith('removed while backing up'))).toBe(true);
    const archived = (await archiveEntries(parts)).map((entry) => entry.path);
    expect(archived).toContain('f00.bin');
    for (const line of skipped) expect(archived).not.toContain(line.split(':')[0]);
    expect(result.partCount).toBe(parts.length);
  });

  test('a file that cannot be opened (denied, or locked by another program) is skipped', async () => {
    const root = await sourceWith({ 'ok.txt': 500, 'locked.bin': 500, 'busy.bin': 500 });
    const parts: Uint8Array[] = [];
    const skipped: string[] = [];
    await packFolder({
      root,
      partBytes: 64 * 1024,
      spoolDir: await spoolDir(),
      spoolPrefix: 'o',
      openFile: async (file) => {
        const name = path.basename(file);
        if (name === 'locked.bin') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        if (name === 'busy.bin') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        return fs.open(file, 'r');
      },
      onPart: async (part) => {
        parts.push(new Uint8Array(await fs.readFile(part.plainPath)));
      },
      onSkip: (rel, reason) => skipped.push(`${rel}: ${reason}`),
    });
    expect(skipped).toContain('locked.bin: file cannot be read (EACCES)');
    expect(skipped).toContain('busy.bin: file cannot be read (EBUSY)');
    const archived = (await archiveEntries(parts)).map((entry) => entry.path);
    expect(archived).toEqual(['ok.txt']);
  });

  fdTest('a pack that fails releases every file it had open', async () => {
    const root = await sourceWith({ 'a.bin': 60_000, 'b.bin': 60_000, 'c/d.bin': 60_000 });
    const before = openFds();
    await expect(
      packFolder({
        root,
        partBytes: 2048,
        spoolDir: await spoolDir(),
        spoolPrefix: 'f',
        onPart: async () => {
          throw new Error('upload failed');
        },
      })
    ).rejects.toThrow('upload failed');
    expect(openFds()).toBe(before);
  });

  test('long names and non-ASCII names are archived with pax records and read back whole', async () => {
    const long = `deep/${'n'.repeat(150)}/ñandú.txt`;
    const root = await sourceWith({ [long]: 1200, 'plain.txt': 10 });
    const parts: Uint8Array[] = [];
    await packFolder({
      root,
      partBytes: 64 * 1024,
      spoolDir: await spoolDir(),
      spoolPrefix: 'l',
      onPart: async (part) => {
        parts.push(new Uint8Array(await fs.readFile(part.plainPath)));
      },
    });
    const entries = await archiveEntries(parts);
    expect(entries.map((entry) => entry.path)).toContain(long);
    expect(entries.find((entry) => entry.path === long)!.type).toBe('File');
  });
});
