import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  createLocalPathSourceAdapter,
  createServerPathSourceAdapter,
  probeGnuRemoteTools,
  type ServerCommandResult,
  type ServerCommandRunner,
} from './incremental-path-source';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-path-source-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

async function readAll(iterable: AsyncIterable<Buffer>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of iterable) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

function findFields(records: string[][]): Buffer {
  return Buffer.concat(
    records.map((fields) =>
      Buffer.concat(fields.flatMap((field) => [Buffer.from(field, 'utf8'), Buffer.from([0])]))
    )
  );
}

describe('local path source adapter', () => {
  test('lists metadata sorted bytewise, applies excludes, skips specials and streams files', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'src');
    await fs.mkdir(path.join(source, 'a'), { recursive: true });
    await fs.mkdir(path.join(source, 'ignored'), { recursive: true });
    await fs.writeFile(path.join(source, 'a', 'nested.txt'), 'nested');
    await fs.writeFile(path.join(source, 'b.txt'), 'bee');
    await fs.writeFile(path.join(source, 'empty.txt'), '');
    await fs.writeFile(path.join(source, 'ignored', 'drop.txt'), 'drop');
    await fs.symlink('b.txt', path.join(source, 'link'));
    await fs.link(path.join(source, 'b.txt'), path.join(source, 'hardlink.txt'));
    const hasMkfifo = Boolean(Bun.which('mkfifo'));
    if (hasMkfifo) {
      Bun.spawnSync(['mkfifo', path.join(source, 'pipe')]);
    }
    const adapter = createLocalPathSourceAdapter({ rootPath: source });
    const listing = await adapter.list({ excludePatterns: ['ignored/'] });
    expect(listing.root.type).toBe('d');
    expect(listing.root.relPath).toBe('');
    expect(listing.entries.map((entry) => entry.relPath)).toEqual([
      'a',
      'a/nested.txt',
      'b.txt',
      'empty.txt',
      'hardlink.txt',
      'link',
    ]);
    expect(listing.skippedSpecial).toBe(hasMkfifo ? 1 : 0);
    const link = listing.entries.find((entry) => entry.relPath === 'link')!;
    expect(link.type).toBe('l');
    expect(link.linkTarget).toBe('b.txt');
    expect(listing.entries.every((entry) => /^\d+\.\d{9}$/.test(entry.mtime))).toBe(true);

    const fetched = await collect(
      adapter.fetch(['a/nested.txt', 'b.txt', 'hardlink.txt', 'empty.txt', 'missing.txt'])
    );
    expect(fetched.map((item) => `${item.kind}:${item.relPath}`)).toEqual([
      'file:a/nested.txt',
      'file:b.txt',
      'file:hardlink.txt',
      'file:empty.txt',
      'missing:missing.txt',
    ]);
    const nested = fetched[0]!;
    const bee = fetched[1]!;
    const hardlink = fetched[2]!;
    const empty = fetched[3]!;
    if (nested.kind === 'file') {
      expect((await readAll(nested.data)).toString()).toBe('nested');
    }
    if (bee.kind === 'file') {
      expect((await readAll(bee.data)).toString()).toBe('bee');
      expect(bee.entry.size).toBe(3);
    }
    if (hardlink.kind === 'file') {
      expect((await readAll(hardlink.data)).toString()).toBe('bee');
      expect(hardlink.entry.type).toBe('f');
    }
    if (empty.kind === 'file') {
      expect((await readAll(empty.data)).length).toBe(0);
    }
  });

  test('supports a single regular file as the source root', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'single.txt');
    await fs.writeFile(file, 'single');
    const adapter = createLocalPathSourceAdapter({ rootPath: file });
    const listing = await adapter.list();
    expect(listing.root.type).toBe('f');
    expect(listing.root.relPath).toBe('');
    expect(listing.entries).toEqual([]);
    const fetched = await collect(adapter.fetch(['']));
    expect(fetched).toHaveLength(1);
    expect(fetched[0]!.kind).toBe('file');
    if (fetched[0]!.kind === 'file') {
      expect((await readAll(fetched[0]!.data)).toString()).toBe('single');
    }
  });
});

describe('server path source adapter', () => {
  test('probeGnuRemoteTools requires GNU find and GNU tar', async () => {
    const calls: string[] = [];
    const ok = await probeGnuRemoteTools(async (command) => {
      calls.push(command);
      return {
        code: 0,
        stdout: 'find (GNU findutils) 4.9.0\n__LAZYBACKUP_VERSION_SPLIT__\ntar (GNU tar) 1.35\n',
        stderr: '',
      };
    });
    expect(ok).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('find --version');
    expect(calls[0]).toContain('tar --version');

    const busyboxFind = await probeGnuRemoteTools(async () => ({
      code: 0,
      stdout: 'BusyBox v1.37.0\n__LAZYBACKUP_VERSION_SPLIT__\ntar (GNU tar) 1.35\n',
      stderr: '',
    }));
    expect(busyboxFind.ok).toBe(false);
    if (!busyboxFind.ok) expect(busyboxFind.reason).toMatch(/GNU findutils/i);

    const busyboxTar = await probeGnuRemoteTools(async () => ({
      code: 0,
      stdout: 'find (GNU findutils) 4.9.0\n__LAZYBACKUP_VERSION_SPLIT__\nBusyBox v1.37.0\n',
      stderr: '',
    }));
    expect(busyboxTar.ok).toBe(false);
    if (!busyboxTar.ok) expect(busyboxTar.reason).toMatch(/GNU tar/i);

    const thrown = await probeGnuRemoteTools(async () => {
      throw new Error('boom');
    });
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.reason).toContain('boom');
  });

  test('parses NUL-separated find listing with newlines, symlinks, sorting and excludes', async () => {
    const commands: string[] = [];
    const records: string[][] = [
      ['d', '', '4096', '1700000000.100000000', '1700000001.200000000', '1', '755', '1000', '1000', 'alice', 'staff', ''],
      ['d', 'dir', '4096', '1700000000.1', '1700000000.2', '2', '700', '1000', '1000', 'alice', 'staff', ''],
      ['f', 'dir/weird\nname.txt', '6', '1700000002.5', '1700000003.6', '3', '640', '1000', '1000', 'alice', 'staff', ''],
      ['l', 'link', '7', '1700000004.1', '1700000004.2', '4', '777', '1000', '1000', 'alice', 'staff', 'target'],
      ['p', 'pipe', '0', '1700000004.1', '1700000004.2', '5', '644', '1000', '1000', 'alice', 'staff', ''],
      ['d', 'skip', '4096', '1700000000.1', '1700000000.2', '6', '755', '1000', '1000', 'alice', 'staff', ''],
      ['f', 'skip/drop.txt', '4', '1700000000.1', '1700000000.2', '7', '644', '1000', '1000', 'alice', 'staff', ''],
      ['f', 'a-b', '1', '1700000000.1', '1700000000.2', '8', '644', '1000', '1000', 'alice', 'staff', ''],
    ];
    const runner: ServerCommandRunner = async ({ command }) => {
      commands.push(command);
      return { code: 0, stdout: findFields(records), stderr: '' };
    };
    const adapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: runner,
    });
    const listing = await adapter.list({ excludePatterns: ['skip/'] });
    expect(commands[0]).toContain("cd -- '/srv/data'");
    expect(commands[0]).toContain('find . -mindepth 0 -printf');
    expect(listing.root.type).toBe('d');
    expect(listing.root.mode).toBe(0o755);
    expect(listing.root.uname).toBe('alice');
    expect(listing.entries.map((entry) => entry.relPath)).toEqual([
      'a-b',
      'dir',
      'dir/weird\nname.txt',
      'link',
    ]);
    expect(listing.skippedSpecial).toBe(1);
    const file = listing.entries.find((entry) => entry.relPath === 'dir/weird\nname.txt')!;
    expect(file.type).toBe('f');
    expect(file.size).toBe(6);
    expect(file.mode).toBe(0o640);
    expect(file.mtime).toBe('1700000002.5');
    expect(file.ctime).toBe('1700000003.6');
    expect(file.ino).toBe('3');
    const link = listing.entries.find((entry) => entry.relPath === 'link')!;
    expect(link.type).toBe('l');
    expect(link.linkTarget).toBe('target');
    expect(link.size).toBe(0);
  });

  test('fetches requested files from a tar stream, reports missing files and maps exit codes', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(dir, 'long.txt'), 'long');
    await fs.writeFile(path.join(dir, 'weird\nname.txt'), 'weird');
    const longName = `${'n'.repeat(120)}.txt`;
    await fs.writeFile(path.join(dir, longName), 'long-name');
    const tarFor = (names: string[]): Buffer => {
      const result = Bun.spawnSync(
        ['tar', '-cf', '-', '--format=gnu', '--no-recursion', '--', ...names],
        { cwd: dir, stdout: 'pipe', stderr: 'pipe' }
      );
      if (result.exitCode !== 0) {
        throw new Error(`tar failed: ${result.stderr.toString()}`);
      }
      return Buffer.from(result.stdout);
    };

    const requested = ['a.txt', 'weird\nname.txt', longName];
    const tarBytes = tarFor(requested);
    const commands: string[] = [];
    const stdins: Buffer[] = [];
    const runner: ServerCommandRunner = async ({ command, stdin }) => {
      commands.push(command);
      stdins.push(Buffer.isBuffer(stdin) ? stdin : Buffer.from(String(stdin ?? ''), 'utf8'));
      return { code: 0, stdout: tarBytes, stderr: '' };
    };
    const adapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: runner,
    });
    const items: string[] = [];
    const contents: Record<string, string> = {};
    for await (const item of adapter.fetch(requested)) {
      items.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') {
        contents[item.relPath] = (await readAll(item.data)).toString();
        expect(item.entry.size).toBe(Buffer.byteLength(contents[item.relPath]!));
        expect(item.entry.type).toBe('f');
      }
    }
    expect(commands[0]).toContain('tar -cf - --format=gnu --no-recursion --hard-dereference --null');
    expect(stdins[0]!.toString('utf8')).toBe(`${requested.join('\0')}\0`);
    expect(items).toEqual([
      'file:a.txt',
      'file:weird\nname.txt',
      `file:${longName}`,
    ]);
    expect(contents).toEqual({
      'a.txt': 'alpha',
      'weird\nname.txt': 'weird',
      [longName]: 'long-name',
    });

    // Missing file in the stream + exit 1 warning.
    const warnings: string[] = [];
    const missingAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({ code: 1, stdout: tarFor(['a.txt']), stderr: 'file changed as we read it' }),
    });
    const missingItems: string[] = [];
    for await (const item of missingAdapter.fetch(['a.txt', 'gone.txt'], {
      onWarning: (message) => warnings.push(message),
    })) {
      missingItems.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') await readAll(item.data);
    }
    expect(missingItems).toEqual(['file:a.txt', 'missing:gone.txt']);
    expect(warnings.some((message) => message.includes('tar exited with status 1'))).toBe(true);
    expect(warnings.some((message) => message.includes('file changed as we read it'))).toBe(true);

    // Exit 2 is a failure.
    const failingAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async (): Promise<ServerCommandResult> => ({
        code: 2,
        stdout: Buffer.alloc(0),
        stderr: 'fatal tar error',
      }),
    });
    await expect(collect(failingAdapter.fetch(['a.txt']))).rejects.toThrow(
      /Remote tar fetch failed \(exit 2\).*fatal tar error/s
    );
  });
});
