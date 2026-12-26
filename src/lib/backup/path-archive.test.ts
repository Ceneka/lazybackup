import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { packLocalPathArchive } from './encrypt-artifact';
import { createLocalPathSourceAdapter } from './incremental-path-source';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-path-archive-'));
afterAll(() => fs.rm(root, { recursive: true, force: true }));

let seq = 0;
let source = '';
beforeEach(async () => {
  seq += 1;
  source = path.join(root, `src-${seq}`);
  await fs.mkdir(source);
});

describe('local archives', () => {
  const list = (archive: string) =>
    spawnSync('tar', ['-tzf', archive]).stdout.toString().split('\n').filter(Boolean).sort();
  const pack = (sourcePath: string, excludePatterns: string[] = []) =>
    packLocalPathArchive({
      sourcePath,
      archiveBaseName: 'pack',
      enableEncryption: false,
      excludePatterns,
    });

  test('a symlinked root is followed and keeps the configured name (TAR-1)', async () => {
    await fs.writeFile(path.join(source, 'a.txt'), 'data');
    const link = path.join(root, `media-${seq}`);
    await fs.symlink(source, link);

    const listing = await createLocalPathSourceAdapter({ rootPath: link }).list();
    expect(listing.root.type).toBe('d');
    expect(listing.entries.map((entry) => entry.relPath)).toEqual(['a.txt']);

    const packed = await pack(link);
    expect(list(packed.localPath)).toEqual([`media-${seq}/`, `media-${seq}/a.txt`]);
    await fs.rm(packed.tmpDir, { recursive: true });

    const dangling = path.join(root, `dangling-${seq}`);
    await fs.symlink('/nowhere-at-all', dangling);
    await expect(createLocalPathSourceAdapter({ rootPath: dangling }).list()).rejects.toThrow(
      `Cannot read source path ${dangling}`
    );
  });

  test('excludes never match the source folder itself (TAR-2)', async () => {
    const build = path.join(source, 'build');
    await fs.mkdir(path.join(build, 'build'), { recursive: true });
    await fs.writeFile(path.join(build, 'keep.txt'), 'data');
    await fs.writeFile(path.join(build, 'build', 'drop.txt'), 'data');
    const packed = await pack(build, ['build']);
    expect(list(packed.localPath)).toEqual(['build/', 'build/keep.txt']);
    await fs.rm(packed.tmpDir, { recursive: true });
  });

  test('content, hard links, symlinks, modes and long names survive a real extract', async () => {
    const long = `${'d'.repeat(120)}/${'f'.repeat(130)}`;
    await fs.mkdir(path.join(source, 'd'.repeat(120)));
    await fs.writeFile(path.join(source, long), 'long');
    await fs.writeFile(path.join(source, 'one'), 'linked data');
    await fs.link(path.join(source, 'one'), path.join(source, 'two'));
    await fs.symlink('one', path.join(source, 'sym'));
    await fs.chmod(path.join(source, 'one'), 0o640);
    await fs.writeFile(path.join(source, 'zero'), '');
    const packed = await pack(source);
    const out = path.join(root, `out-${seq}`);
    await fs.mkdir(out);
    expect(spawnSync('tar', ['-xzf', packed.localPath, '-C', out]).status).toBe(0);
    const base = path.join(out, path.basename(source));
    expect(await fs.readFile(path.join(base, long), 'utf8')).toBe('long');
    expect(await fs.readFile(path.join(base, 'two'), 'utf8')).toBe('linked data');
    const [one, two] = await Promise.all(['one', 'two'].map((f) => fs.stat(path.join(base, f))));
    expect(one!.ino).toBe(two!.ino);
    expect(one!.mode & 0o777).toBe(0o640);
    expect(await fs.readlink(path.join(base, 'sym'))).toBe('one');
    expect((await fs.stat(path.join(base, 'zero'))).size).toBe(0);
    await fs.rm(packed.tmpDir, { recursive: true });
  });

  test('a name that is not UTF-8 is kept byte for byte', async () => {
    const name = Buffer.concat([Buffer.from(`${source}/caf`), Buffer.from([0xe9])]);
    try {
      await fs.writeFile(name, 'latin1');
    } catch {
      return; // The file system only accepts UTF-8 names.
    }
    const packed = await pack(source, [path.basename(source)]);
    const out = path.join(root, `out-${seq}`);
    await fs.mkdir(out);
    expect(spawnSync('tar', ['-xzf', packed.localPath, '-C', out]).status).toBe(0);
    const names = (await fs.readdir(path.join(out, path.basename(source)), {
      encoding: 'buffer',
    })) as Buffer[];
    expect(names.map((item) => item.toString('hex'))).toEqual(['636166e9']);
    await fs.rm(packed.tmpDir, { recursive: true });
  });
});
