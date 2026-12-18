import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gzipSync } from 'zlib';
import { readTarGzMembers, validateTarMembers } from '@/lib/backup/archive-safety';
import {
  TAR_BLOCK_SIZE,
  TAR_END_OF_ARCHIVE_BYTES,
  buildTarHeaderBlocks,
  parseTarMtimeSeconds,
  tarEntryArchiveName,
  tarMemberBytes,
  type TarEntry,
} from './tar-writer';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-writer-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function entry(overrides: Partial<TarEntry> & Pick<TarEntry, 'relPath' | 'type'>): TarEntry {
  return {
    size: 0,
    mtime: '1700000000.123456789',
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    uname: 'alice',
    gname: 'staff',
    linkTarget: '',
    ...overrides,
  };
}

async function buildTarBytes(
  items: Array<{ entry: TarEntry; data?: Buffer }>,
  rootName = 'root'
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (const item of items) {
    const data =
      item.data !== undefined
        ? (async function* () {
            yield item.data!;
          })()
        : undefined;
    for await (const chunk of tarMemberBytes(item.entry, rootName, data)) {
      parts.push(chunk);
    }
  }
  parts.push(Buffer.alloc(TAR_END_OF_ARCHIVE_BYTES));
  return Buffer.concat(parts);
}

describe('deterministic tar writer', () => {
  test('produces identical bytes for identical metadata and integer-second mtime', async () => {
    const longName = `${'x'.repeat(120)}.txt`;
    const items = [
      { entry: entry({ relPath: '', type: 'd', mode: 0o755, size: 0 }) },
      { entry: entry({ relPath: 'dir', type: 'd', mode: 0o750, size: 0 }) },
      { entry: entry({ relPath: 'dir/file.txt', type: 'f', size: 5 }), data: Buffer.from('hello') },
      { entry: entry({ relPath: longName, type: 'f', size: 0 }), data: Buffer.alloc(0) },
      { entry: entry({ relPath: 'link', type: 'l', linkTarget: 'dir/file.txt' }) },
    ];
    const first = await buildTarBytes(items);
    const second = await buildTarBytes(items);
    expect(first.equals(second)).toBe(true);
    // Integer-second mtime: fractional differences must not change bytes.
    const a = await buildTarBytes([
      { entry: entry({ relPath: 'a', type: 'f', size: 1, mtime: '1234.9' }), data: Buffer.from('a') },
    ]);
    const b = await buildTarBytes([
      { entry: entry({ relPath: 'a', type: 'f', size: 1, mtime: '1234.1' }), data: Buffer.from('a') },
    ]);
    expect(a.equals(b)).toBe(true);
    // Metadata changes do change bytes.
    const c = await buildTarBytes([
      { entry: entry({ relPath: 'a', type: 'f', size: 1, mtime: '1235.0' }), data: Buffer.from('a') },
    ]);
    expect(a.equals(c)).toBe(false);
  });

  test('archive names prefix the root folder; directories end with /', () => {
    expect(tarEntryArchiveName('root', { relPath: '', type: 'd' })).toBe('root/');
    expect(tarEntryArchiveName('root', { relPath: 'a', type: 'd' })).toBe('root/a/');
    expect(tarEntryArchiveName('root', { relPath: 'a/b.txt', type: 'f' })).toBe('root/a/b.txt');
    expect(tarEntryArchiveName('root', { relPath: 'a/link', type: 'l' })).toBe('root/a/link');
    expect(parseTarMtimeSeconds('1700000000.9')).toBe(1700000000);
    expect(parseTarMtimeSeconds(1700000000.9)).toBe(1700000000);
    expect(parseTarMtimeSeconds('-0.5')).toBe(-1);
    expect(() => tarEntryArchiveName('root', { relPath: '../escape', type: 'f' })).toThrow();
    expect(() => tarEntryArchiveName('root', { relPath: '/abs', type: 'f' })).toThrow();
  });

  test('emits GNU L/K long-name headers for long paths and link targets', () => {
    const longPath = `dir/${'a'.repeat(120)}.txt`;
    const longTarget = `../${'b'.repeat(140)}`;
    const blocks = buildTarHeaderBlocks(
      entry({ relPath: longPath, type: 'l', linkTarget: longTarget }),
      'root'
    );
    expect(blocks.length % 1).toBe(0);
    expect(blocks[0]!.length).toBe(TAR_BLOCK_SIZE);
    // K loads link target, then L loads path, then the real symlink header.
    expect(String.fromCharCode(blocks[0]![156]!)).toBe('K');
    expect(String.fromCharCode(blocks[2]![156]!)).toBe('L');
    expect(String.fromCharCode(blocks[4]![156]!)).toBe('2');
    expect(blocks[0]!.subarray(0, 100).toString('utf8')).toContain('././@LongLink');
  });

  test('GNU tar, BusyBox tar and archive-safety extract the generated tree', async () => {
    const dir = await tempDir();
    const longName = `long/${'n'.repeat(110)}.txt`;
    const longTarget = `dir/${'t'.repeat(120)}`;
    const items = [
      { entry: entry({ relPath: '', type: 'd', mode: 0o755 }) },
      { entry: entry({ relPath: 'dir', type: 'd', mode: 0o755 }) },
      {
        entry: entry({ relPath: 'dir/hello.txt', type: 'f', size: 6, mode: 0o640 }),
        data: Buffer.from('hello\n'),
      },
      {
        entry: entry({ relPath: 'dir/empty', type: 'f', size: 0, mode: 0o600 }),
        data: Buffer.alloc(0),
      },
      {
        entry: entry({ relPath: longName, type: 'f', size: 4, mode: 0o644 }),
        data: Buffer.from('long'),
      },
      { entry: entry({ relPath: 'dir/link', type: 'l', linkTarget: longTarget }) },
    ];
    const tarBytes = await buildTarBytes(items, 'root');
    expect(tarBytes.length % TAR_BLOCK_SIZE).toBe(0);
    const archivePath = path.join(dir, 'tree.tar');
    await fs.writeFile(archivePath, tarBytes);

    const verifyExtracted = async (outDir: string) => {
      const root = path.join(outDir, 'root');
      expect(await fs.readFile(path.join(root, 'dir/hello.txt'), 'utf8')).toBe('hello\n');
      expect((await fs.stat(path.join(root, 'dir/empty'))).size).toBe(0);
      expect((await fs.stat(path.join(root, 'dir/hello.txt'))).mode & 0o777).toBe(0o640);
      expect(await fs.readFile(path.join(root, longName), 'utf8')).toBe('long');
      expect(await fs.readlink(path.join(root, 'dir/link'))).toBe(longTarget);
    };

    const gnuOut = path.join(dir, 'gnu');
    await fs.mkdir(gnuOut);
    const gnu = Bun.spawnSync(['tar', '-xf', archivePath, '-C', gnuOut]);
    expect(gnu.exitCode, gnu.stderr.toString()).toBe(0);
    await verifyExtracted(gnuOut);

    const busybox = Bun.which('busybox');
    if (busybox) {
      const bbOut = path.join(dir, 'busybox');
      await fs.mkdir(bbOut);
      const bb = Bun.spawnSync([busybox, 'tar', '-xf', archivePath, '-C', bbOut]);
      expect(bb.exitCode, bb.stderr.toString()).toBe(0);
      await verifyExtracted(bbOut);
    }

    // tar-stream (used by restore safety checks / archive inspection) handles GNU L/K.
    const gzPath = path.join(dir, 'tree.tar.gz');
    await fs.writeFile(gzPath, gzipSync(tarBytes));
    const members = await readTarGzMembers(gzPath);
    expect(validateTarMembers(members)).toEqual([]);
    expect(members.some((m) => m.name === `root/${longName}`)).toBe(true);
    expect(members.some((m) => m.type === 'l' && m.linkTarget === longTarget)).toBe(true);
  });
});
