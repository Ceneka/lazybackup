import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  IncrementalSourceFallbackError,
  buildFindPruneExpression,
  countFindVanished,
  createLocalPathSourceAdapter,
  createServerPathSourceAdapter,
  probeGnuRemoteTools,
  type PathSourceFetchSummary,
  type ServerCommandResult,
  type ServerCommandRunner,
} from './incremental-path-source';
import type { PathSourceEntry } from './incremental-path-source';
import { createExcludeMatcher } from './exclude-patterns';
import { buildTarHeaderBlocks } from '@/lib/dedup/tar-writer';
import { parseTarHeaderBlock } from '@/lib/dedup/tar-reader';

const tempDirs: string[] = [];
const DIR_MARKER = '__LAZYBACKUP_SOURCE_IS_DIR__';
const VERSION_SPLIT = '__LAZYBACKUP_VERSION_SPLIT__';
const GNU_TOOLS = `find (GNU findutils) 4.9.0\n${VERSION_SPLIT}\ntar (GNU tar) 1.35\n`;
const GNU_TOOLS_WITH_DIR = `\n${DIR_MARKER}\n${GNU_TOOLS}`;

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

type FindField = string | Buffer;

function findRecordFields(fields: FindField[]): Buffer {
  const normalized: FindField[] =
    fields.length === 12 ? [...fields, '1'] : fields;
  return Buffer.concat(
    normalized.flatMap((field) => [
      Buffer.isBuffer(field) ? field : Buffer.from(field, 'utf8'),
      Buffer.from([0]),
    ])
  );
}

function findFields(records: FindField[][]): Buffer {
  return Buffer.concat(records.map(findRecordFields));
}

const ROOT_RECORD: FindField[] = [
  'd', '', '4096', '1700000000.100000000', '1700000001.200000000', '1', '755',
  '1000', '1000', 'alice', 'staff', '', '2',
];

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
    expect(listing.vanishedDuringListing).toBe(0);
    const link = listing.entries.find((entry) => entry.relPath === 'link')!;
    expect(link.type).toBe('l');
    expect(link.linkTarget).toBe('b.txt');
    const hardlink = listing.entries.find((entry) => entry.relPath === 'hardlink.txt')!;
    expect(hardlink.nlink).toBe(2);
    expect(listing.entries.every((entry) => /^-?\d+\.\d{9}$/.test(entry.mtime))).toBe(true);

    const warnings: string[] = [];
    const summaries: PathSourceFetchSummary[] = [];
    const fetched = await collect(
      adapter.fetch(['a/nested.txt', 'b.txt', 'hardlink.txt', 'empty.txt', 'missing.txt'], {
        onWarning: (message) => warnings.push(message),
        onCompletion: (summary) => summaries.push(summary),
      })
    );
    expect(fetched.map((item) => `${item.kind}:${item.relPath}`)).toEqual([
      'file:a/nested.txt',
      'file:b.txt',
      'file:hardlink.txt',
      'file:empty.txt',
    ]);
    expect(summaries[0]).toEqual({ vanishedPaths: ['missing.txt'], changedPaths: [] });
    expect(warnings.some((w) => w.includes('missing.txt vanished'))).toBe(true);
    const nested = fetched[0]!;
    const bee = fetched[1]!;
    const hard = fetched[2]!;
    const empty = fetched[3]!;
    if (nested.kind === 'file') {
      expect((await readAll(nested.data)).toString()).toBe('nested');
    }
    if (bee.kind === 'file') {
      expect((await readAll(bee.data)).toString()).toBe('bee');
      expect(bee.entry.size).toBe(3);
    }
    if (hard.kind === 'file') {
      expect((await readAll(hard.data)).toString()).toBe('bee');
      expect(hard.entry.type).toBe('f');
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

  test('falls back for non-UTF-8 names and reports vanished entries during listing', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'src');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'keep.txt'), 'ok');
    const badPath = Buffer.concat([
      Buffer.from(`${source}/bad-`, 'utf8'),
      Buffer.from([0xff]),
    ]);
    await fs.writeFile(badPath, 'x');
    const adapter = createLocalPathSourceAdapter({ rootPath: source });
    const error = await adapter.list().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IncrementalSourceFallbackError);
    expect((error as IncrementalSourceFallbackError).reason).toBe(
      'non-UTF-8 file name (bad-\\xff)'
    );
    await fs.rm(badPath);

    let vanishedOnce = false;
    const racing = createLocalPathSourceAdapter({
      rootPath: source,
      lstatImpl: async (target) => {
        if (!vanishedOnce && target.endsWith(`${path.sep}keep.txt`)) {
          vanishedOnce = true;
          const err = new Error('ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return fs.lstat(target, { bigint: true });
      },
    });
    const listing = await racing.list();
    expect(listing.entries).toEqual([]);
    expect(listing.vanishedDuringListing).toBe(1);
  });

  test('local fetch pads shrunk files, truncates grown files, warns and does not catalogue them', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'src');
    await fs.mkdir(source, { recursive: true });
    const shrinkPath = path.join(source, 'shrink.bin');
    const growPath = path.join(source, 'grow.bin');
    await fs.writeFile(shrinkPath, Buffer.from('0123456789abcdef'));
    await fs.writeFile(growPath, Buffer.from('12345'));
    const adapter = createLocalPathSourceAdapter({ rootPath: source });

    // Shrink after fstat but before reading data: pad with zeros like tar.
    const shrinkWarnings: string[] = [];
    const shrinkSummaries: PathSourceFetchSummary[] = [];
    const shrinkItems: Array<{ entry: PathSourceEntry; data: Buffer }> = [];
    for await (const item of adapter.fetch(['shrink.bin'], {
      onWarning: (message) => shrinkWarnings.push(message),
      onCompletion: (summary) => shrinkSummaries.push(summary),
    })) {
      if (item.kind !== 'file') continue;
      await fs.truncate(shrinkPath, 4);
      const data = await readAll(item.data);
      shrinkItems.push({ entry: item.entry, data });
    }
    expect(shrinkItems).toHaveLength(1);
    expect(shrinkItems[0]!.entry.size).toBe(16);
    expect(shrinkItems[0]!.data.toString('utf8')).toBe('0123\0\0\0\0\0\0\0\0\0\0\0\0');
    expect(shrinkSummaries[0]).toEqual({ vanishedPaths: [], changedPaths: ['shrink.bin'] });
    expect(shrinkWarnings.some((w) => w.includes('shrink.bin changed'))).toBe(true);

    // Grow after fstat: stream exactly the header size and mark changed.
    const growWarnings: string[] = [];
    const growSummaries: PathSourceFetchSummary[] = [];
    const growItems: Array<{ entry: PathSourceEntry; data: Buffer }> = [];
    for await (const item of adapter.fetch(['grow.bin'], {
      onWarning: (message) => growWarnings.push(message),
      onCompletion: (summary) => growSummaries.push(summary),
    })) {
      if (item.kind !== 'file') continue;
      await fs.appendFile(growPath, '67890');
      const data = await readAll(item.data);
      growItems.push({ entry: item.entry, data });
    }
    expect(growItems[0]!.data.toString('utf8')).toBe('12345');
    expect(growSummaries[0]).toEqual({ vanishedPaths: [], changedPaths: ['grow.bin'] });
    expect(growWarnings.some((w) => w.includes('grow.bin changed'))).toBe(true);
  });

  test('local listing prunes excluded unreadable directories and fails on unexcluded ones', async () => {
    const dir = await tempDir();
    const source = path.join(dir, 'src');
    const locked = path.join(source, 'locked');
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, 'secret.txt'), 'shh');
    await fs.chmod(locked, 0o000);
    try {
      const excluded = createLocalPathSourceAdapter({ rootPath: source });
      const listing = await excluded.list({ excludePatterns: ['locked/'] });
      expect(listing.entries.map((entry) => entry.relPath)).toEqual([]);

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const all = createLocalPathSourceAdapter({ rootPath: source });
        await expect(all.list()).rejects.toThrow(
          /Cannot list source directory .*locked.*(EACCES|permission denied)/i
        );
      }
    } finally {
      await fs.chmod(locked, 0o755);
    }
  });
});

describe('live sources', () => {
  const HAS_GNU =
    /GNU find/.test(Bun.spawnSync(['sh', '-c', 'find --version'], { stderr: 'ignore' }).stdout.toString()) &&
    /GNU tar/.test(Bun.spawnSync(['tar', '--version'], { stderr: 'ignore' }).stdout.toString());
  /** Runs the adapter's real command in a local shell. */
  const localRunner = async (options: {
    command: string;
    stdin?: Buffer | string;
  }): Promise<ServerCommandResult> => {
    const child = Bun.spawnSync(['sh', '-c', options.command], {
      stdin: Buffer.from(options.stdin ?? ''),
    });
    return {
      code: child.exitCode,
      stdout: Buffer.from(child.stdout),
      stderr: child.stderr.toString(),
    };
  };

  test('local listing: a folder that vanishes is skipped, the source itself is not (TAR-8)', async () => {
    const source = path.join(await tempDir(), 'src');
    await fs.mkdir(path.join(source, 'gone', 'inner'), { recursive: true });
    await fs.writeFile(path.join(source, 'keep.txt'), 'ok');
    const vanishing = (strict: boolean) =>
      createLocalPathSourceAdapter({
        rootPath: source,
        strict,
        lstatImpl: async (target) => {
          const stat = await fs.lstat(target, { bigint: true });
          if (target.endsWith('/gone')) await fs.rm(target, { recursive: true });
          return stat;
        },
      });
    const listing = await vanishing(false).list();
    expect(listing.entries.map((entry) => entry.relPath)).toEqual(['keep.txt']);
    expect(listing.vanishedDuringListing).toBe(1);
    await fs.mkdir(path.join(source, 'gone'));
    await expect(vanishing(true).list()).rejects.toThrow(/vanished while listing: gone/);
    await fs.rm(source, { recursive: true });
    await expect(vanishing(false).list()).rejects.toThrow(/Cannot read source path/);
  });

  test('server listing: only vanished entries below the source are tolerated (TAR-8)', async () => {
    expect(countFindVanished("find: './a/b': No such file or directory\n")).toBe(1);
    expect(countFindVanished("find: '.': No such file or directory\n")).toBeNull();
    expect(
      countFindVanished("find: './a': No such file or directory\nfind: './b': Permission denied\n")
    ).toBeNull();
    expect(countFindVanished("find: './a': No such file or directory\n…(stderr truncated)")).toBeNull();
    if (!HAS_GNU) return;
    const source = path.join(await tempDir(), 'src');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'keep.txt'), 'ok');
    const listWith = (stderr: string, code: number) =>
      createServerPathSourceAdapter({
        remotePath: source,
        runCommand: async (options) => ({ ...(await localRunner(options)), stderr, code }),
      }).list();
    const listing = await listWith("find: './sess/1': No such file or directory\n", 1);
    expect(listing.entries.map((entry) => entry.relPath)).toEqual(['keep.txt']);
    expect(listing.vanishedDuringListing).toBe(1);
    await expect(listWith("find: './x': Permission denied\n", 1)).rejects.toThrow(/Permission denied/);
    await expect(listWith('', 1)).rejects.toThrow(/exit 1/);
  });

  test('server fetch: any file name may vanish or be fetched (TAR-9)', async () => {
    if (!HAS_GNU) return;
    const source = path.join(await tempDir(), 'src');
    await fs.mkdir(source, { recursive: true });
    const names = [
      'año.log', '1700.M1P2.host:2,S', 'a\\tb', 'back\\slash', 'tab\tx', 'new\nline', 'bell\x07',
      '-dash', '--x=y', ' sp ', 'a: b', '\u200bzw', 'plain', '\x01\x7f',
    ];
    const adapter = createServerPathSourceAdapter({ remotePath: source, runCommand: localRunner });
    const fetchAll = async () => {
      const got: string[] = [];
      let vanished: string[] = [];
      for await (const file of adapter.fetch(names, {
        onCompletion: (summary) => {
          vanished = summary.vanishedPaths;
        },
      })) {
        got.push(file.relPath);
        if (file.kind === 'file') for await (const _ of file.data);
      }
      return { got, vanished };
    };
    for (const name of names) await fs.writeFile(path.join(source, name), 'x');
    expect(await fetchAll()).toEqual({ got: names, vanished: [] });
    for (const name of names.slice(1)) await fs.rm(path.join(source, name));
    expect(await fetchAll()).toEqual({ got: names.slice(0, 1), vanished: names.slice(1) });
  });

  test('a symlink target that is not UTF-8 keeps its bytes (TAR-16)', async () => {
    const source = path.join(await tempDir(), 'src');
    await fs.mkdir(source, { recursive: true });
    const target = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    await fs.symlink(target, path.join(source, 'link'));
    const listing = await createLocalPathSourceAdapter({ rootPath: source }).list();
    const blocks = buildTarHeaderBlocks(listing.entries[0]!, 'src');
    expect(parseTarHeaderBlock(blocks.at(-1)!).linknameBytes).toEqual(target);
  });
});

describe('server path source adapter', () => {
  test('probeGnuRemoteTools checks the directory, GNU find and GNU tar', async () => {
    const calls: string[] = [];
    const ok = await probeGnuRemoteTools(
      async (command) => {
        calls.push(command);
        return { code: 0, stdout: GNU_TOOLS_WITH_DIR, stderr: '' };
      },
      '/srv/data'
    );
    expect(ok).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("test -d '/srv/data'");
    expect(calls[0]).toContain('find --version');
    expect(calls[0]).toContain('tar --version');

    const notDir = await probeGnuRemoteTools(
      async () => ({ code: 0, stdout: GNU_TOOLS, stderr: '' }),
      '/srv/file'
    );
    expect(notDir).toEqual({
      ok: false,
      reason: 'source path is not a directory',
      kind: 'source',
    });

    const busyboxFind = await probeGnuRemoteTools(
      async () => ({
        code: 0,
        stdout: `\n${DIR_MARKER}\nBusyBox v1.37.0\n${VERSION_SPLIT}\ntar (GNU tar) 1.35\n`,
        stderr: '',
      }),
      '/srv/data'
    );
    expect(busyboxFind.ok).toBe(false);
    if (!busyboxFind.ok) {
      expect(busyboxFind.reason).toMatch(/GNU findutils/i);
      expect(busyboxFind.kind).toBe('tools');
    }

    const busyboxTar = await probeGnuRemoteTools(
      async () => ({
        code: 0,
        stdout: `\n${DIR_MARKER}\nfind (GNU findutils) 4.9.0\n${VERSION_SPLIT}\nBusyBox v1.37.0\n`,
        stderr: '',
      }),
      '/srv/data'
    );
    expect(busyboxTar.ok).toBe(false);
    if (!busyboxTar.ok) {
      expect(busyboxTar.reason).toMatch(/GNU tar/i);
      expect(busyboxTar.kind).toBe('tools');
    }

    const thrown = await probeGnuRemoteTools(async () => {
      throw new Error('boom');
    }, '/srv/data');
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) {
      expect(thrown.reason).toContain('boom');
      expect(thrown.kind).toBe('connection');
    }

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      probeGnuRemoteTools(async () => ({ code: 0, stdout: '', stderr: '' }), '/srv/data', controller.signal)
    ).rejects.toThrow('cancelled');
  });

  test('probeGnuRemoteTools parses the output of its own command run by a real shell', async () => {
    // Stub find/tar as shell functions so the real command text (marker order
    // included) is executed; only the version strings are faked.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-probe-'));
    const file = path.join(dir, 'file.txt');
    await fs.writeFile(file, 'x');
    const runWith = (findVersion: string, tarVersion: string) =>
      async (command: string) => {
        const script =
          `find() { echo '${findVersion}'; }; tar() { echo '${tarVersion}'; }; ${command}`;
        const result = Bun.spawnSync(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
        return {
          code: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        };
      };
    try {
      const gnu = runWith('find (GNU findutils) 4.10.0', 'tar (GNU tar) 1.35');
      expect(await probeGnuRemoteTools(gnu, dir)).toEqual({ ok: true });
      expect(await probeGnuRemoteTools(gnu, file)).toMatchObject({ ok: false, kind: 'source' });
      expect(
        await probeGnuRemoteTools(runWith('BusyBox v1.37.0', 'tar (GNU tar) 1.35'), dir)
      ).toMatchObject({ ok: false, reason: 'GNU findutils was not found (find --version)' });
      expect(
        await probeGnuRemoteTools(runWith('find (GNU findutils) 4.10.0', 'tar (busybox) 1.37.0'), dir)
      ).toMatchObject({ ok: false, reason: 'GNU tar was not found (tar --version)' });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('buildFindPruneExpression only prunes exact equivalents', () => {
    const expr = buildFindPruneExpression([
      'skip/',
      '*.tmp',
      '/rooted/',
      '/a/b',
      'a/**/b',
      'foo/bar',
      'foo/**/bar',
      'weird\'name/',
    ]);
    expect(expr).toContain("-name 'skip'");
    expect(expr).toContain("-name '*.tmp'");
    expect(expr).toContain("-path './rooted'");
    expect(expr).toContain("-path './a/b'");
    expect(expr).toContain("-name 'weird'\\''name'");
    expect(expr).not.toContain('a/**/b');
    expect(expr).not.toContain('foo/bar');
    expect(expr).not.toContain('foo/**/bar');
    expect(expr.match(/-name /g)?.length).toBe(3);
    expect(expr.match(/-path '\.\//g)?.length).toBe(2);
    expect(expr).toContain('-type d');
    expect(expr).toContain('-prune');
  });

  test('find pruning agrees with the matcher, also after + rules', async () => {
    const root = await tempDir();
    const files = [
      'files/a', 'files/temp/b', 'files/sub/temp/c', 'public/css/d', 'public-bk/e',
      'db/mysql/f', 'db/public/g', '.hidden/h', 'logs/i', 'top.txt', 'a/b/c/j', 'a/b/k', 'a/x/l',
    ];
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), 'x');
    }
    const find = (patterns: string[]) => {
      // -print, not -printf: the tests also run on Alpine, whose find lacks it.
      const command = `find . -mindepth 0${buildFindPruneExpression(patterns)} -print`;
      const run = Bun.spawnSync(['sh', '-c', command], {
        cwd: root,
        env: { ...process.env, LC_ALL: 'C' },
      });
      expect(run.stderr.toString()).toBe('');
      return run.stdout
        .toString()
        .split('\n')
        .filter((line) => line.startsWith('./'))
        .map((line) => line.slice(2))
        .sort();
    };
    const everything = find([]);
    const isDir = (rel: string) => everything.some((other) => other.startsWith(`${rel}/`));
    const cases: Array<{ patterns: string[]; notRead: string[] }> = [
      { patterns: ['+ /files/', '+ /public/', '/*'], notRead: ['db/mysql', '.hidden/h', 'public-bk/e'] },
      { patterns: ['+ /files', '+ /public', '/*', 'temp/'], notRead: ['db/mysql', 'files/temp/b'] },
      { patterns: ['+ /a/', '+ /a/b', '/a/*', '/*'], notRead: ['a/x/l', 'files/a'] },
      { patterns: ['temp/', '+ /files/', '/*'], notRead: ['files/temp/b', 'db/mysql'] },
      { patterns: ['+ public', 'db/'], notRead: ['db/mysql'] },
      { patterns: ['+ db/public', '/*'], notRead: [] },
      { patterns: ['+ /files/**', '/*'], notRead: [] },
      { patterns: ['/publi?*'], notRead: ['public/css', 'public-bk/e'] },
      { patterns: ['/a/*/c'], notRead: [] },
      { patterns: ['/logs/', '!', '/db/'], notRead: ['db/mysql'] },
    ];
    for (const { patterns, notRead } of cases) {
      const excluded = createExcludeMatcher(patterns);
      const keep = (list: string[]) => list.filter((rel) => !excluded(rel, isDir(rel)));
      const pruned = find(patterns);
      expect({ patterns, kept: keep(pruned) }).toEqual({ patterns, kept: keep(everything) });
      for (const rel of notRead) expect(pruned).not.toContain(rel);
    }
  });

  test('parses NUL-separated find listing with newlines, symlinks, nlink, sorting and excludes', async () => {
    const commands: string[] = [];
    const records: FindField[][] = [
      ROOT_RECORD,
      ['d', 'dir', '4096', '1700000000.1', '1700000000.2', '2', '700', '1000', '1000', 'alice', 'staff', '', '2'],
      ['f', 'dir/weird\nname.txt', '6', '1700000002.5', '1700000003.6', '3', '640', '1000', '1000', 'alice', 'staff', '', '3'],
      ['l', 'link', '7', '1700000004.1', '1700000004.2', '4', '777', '1000', '1000', 'alice', 'staff', 'target', '1'],
      ['p', 'pipe', '0', '1700000004.1', '1700000004.2', '5', '644', '1000', '1000', 'alice', 'staff', '', '1'],
      ['d', 'skip', '4096', '1700000000.1', '1700000000.2', '6', '755', '1000', '1000', 'alice', 'staff', '', '2'],
      ['f', 'skip/drop.txt', '4', '1700000000.1', '1700000000.2', '7', '644', '1000', '1000', 'alice', 'staff', '', '1'],
      ['f', 'a-b', '1', '1700000000.1', '1700000000.2', '8', '644', '1000', '1000', 'alice', 'staff', '', '1'],
    ];
    const runner: ServerCommandRunner = async ({ command }) => {
      commands.push(command);
      return { code: 0, stdout: findFields(records), stderr: '' };
    };
    const adapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: runner,
    });
    const listing = await adapter.list({
      excludePatterns: ['skip/', 'a/**/b'],
    });
    expect(commands[0]).toContain("cd -- '/srv/data'");
    expect(commands[0]).toContain('find . -ignore_readdir_race -mindepth 0');
    expect(commands[0]).toContain("-name 'skip'");
    expect(commands[0]).not.toContain('a/**/b');
    expect(commands[0]).toContain('%n');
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
    expect(file.nlink).toBe(3);
    const link = listing.entries.find((entry) => entry.relPath === 'link')!;
    expect(link.type).toBe('l');
    expect(link.linkTarget).toBe('target');
    expect(link.size).toBe(0);
  });

  test('remote listing falls back on non-UTF-8 names and too many entries, and fails on permission denied', async () => {
    const badRecord: FindField[] = [
      'f',
      Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff])]),
      '1', '1700000000.1', '1700000000.2', '2', '644', '1000', '1000', 'alice', 'staff', '', '1',
    ];
    const badAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 0,
        stdout: findFields([ROOT_RECORD, badRecord]),
        stderr: '',
      }),
    });
    const badError = await badAdapter.list().catch((error: unknown) => error);
    expect(badError).toBeInstanceOf(IncrementalSourceFallbackError);
    expect((badError as IncrementalSourceFallbackError).reason).toBe(
      'non-UTF-8 file name (bad-\\xff)'
    );

    const bigAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      maxListingBytes: 16,
      runCommand: async () => ({
        code: 0,
        stdout: findFields([ROOT_RECORD]),
        stderr: '',
      }),
    });
    const bigError = await bigAdapter.list().catch((error: unknown) => error);
    expect(bigError).toBeInstanceOf(IncrementalSourceFallbackError);
    expect((bigError as IncrementalSourceFallbackError).reason).toBe(
      'source has too many entries for incremental listing'
    );

    const commands: string[] = [];
    const excludedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async ({ command }) => {
        commands.push(command);
        return {
          code: 0,
          stdout: findFields([
            ROOT_RECORD,
            ['f', 'keep.txt', '1', '1700000000.1', '1700000000.2', '2', '644', '1000', '1000', 'alice', 'staff', '', '1'],
          ]),
          stderr: '',
        };
      },
    });
    const excluded = await excludedAdapter.list({ excludePatterns: ['locked/'] });
    expect(excluded.entries.map((entry) => entry.relPath)).toEqual(['keep.txt']);
    expect(commands[0]).toContain("-name 'locked'");

    const deniedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 1,
        stdout: Buffer.alloc(0),
        stderr: "find: './locked': Permission denied\n",
      }),
    });
    await expect(deniedAdapter.list()).rejects.toThrow(
      /Remote listing failed \(exit 1\): find: '\.\/locked': Permission denied/s
    );

    const fileRootAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 0,
        stdout: findFields([
          ['f', '', '4', '1700000000.1', '1700000000.2', '1', '644', '1000', '1000', 'alice', 'staff', '', '1'],
        ]),
        stderr: '',
      }),
    });
    const fileRootError = await fileRootAdapter.list().catch((error: unknown) => error);
    expect(fileRootError).toBeInstanceOf(IncrementalSourceFallbackError);
    expect((fileRootError as IncrementalSourceFallbackError).reason).toBe(
      'source path is not a directory'
    );
  });

  test('fetches requested files from a tar stream and reports completion', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'a.txt'), 'alpha');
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
    const summaries: PathSourceFetchSummary[] = [];
    for await (const item of adapter.fetch(requested, {
      onCompletion: (summary) => summaries.push(summary),
    })) {
      items.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') {
        contents[item.relPath] = (await readAll(item.data)).toString();
        expect(item.entry.size).toBe(Buffer.byteLength(contents[item.relPath]!));
        expect(item.entry.type).toBe('f');
      }
    }
    expect(commands[0]).toContain('tar -cf - --format=gnu --no-recursion --hard-dereference --null');
    expect(commands[0]).toContain('--null --no-unquote -T -');
    expect(commands[0]).not.toContain('--ignore-failed-read');
    expect(stdins[0]!.toString('utf8')).toBe(requested.map((name) => `./${name}\0`).join(''));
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
    expect(summaries[0]).toEqual({ vanishedPaths: [], changedPaths: [] });
  });

  test('vanished files are skipped with warnings, changed files warn, other errors fail', async () => {
    const dir = await tempDir();
    await fs.writeFile(path.join(dir, 'a.txt'), 'alpha');
    await fs.writeFile(path.join(dir, 'b.txt'), 'bravo');
    await fs.writeFile(path.join(dir, 'dir'), 'file');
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

    // Vanished between listing and fetch: tar exits 2, member omitted, warning emitted.
    const vanishedWarnings: string[] = [];
    const vanishedSummaries: PathSourceFetchSummary[] = [];
    const vanishedItems: string[] = [];
    const vanishedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 2,
        stdout: tarFor(['a.txt']),
        stderr:
          'tar: gone.txt: Cannot stat: No such file or directory\n' +
          'tar: Exiting with failure status due to previous errors\n',
      }),
    });
    for await (const item of vanishedAdapter.fetch(['a.txt', 'gone.txt'], {
      onWarning: (message) => vanishedWarnings.push(message),
      onCompletion: (summary) => vanishedSummaries.push(summary),
    })) {
      vanishedItems.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') await readAll(item.data);
    }
    expect(vanishedItems).toEqual(['file:a.txt']);
    expect(vanishedSummaries[0]).toEqual({ vanishedPaths: ['gone.txt'], changedPaths: [] });
    expect(vanishedWarnings.some((w) => w.includes('gone.txt vanished'))).toBe(true);

    // Vanished warning list is capped at 20 names plus "and N more".
    const manyNames = Array.from({ length: 25 }, (_, i) => `gone-${i}.txt`);
    const manyWarnings: string[] = [];
    const manyAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 2,
        stdout: Buffer.alloc(0),
        stderr:
          manyNames.map((name) => `tar: ${name}: Cannot stat: No such file or directory`).join('\n') +
          '\ntar: Exiting with failure status due to previous errors\n',
      }),
    });
    const manyItems = await collect(
      manyAdapter.fetch(manyNames, { onWarning: (message) => manyWarnings.push(message) })
    );
    expect(manyItems).toEqual([]);
    expect(manyWarnings.filter((w) => w.includes('vanished before'))).toHaveLength(21);
    expect(manyWarnings.some((w) => w.includes('and 5 more files vanished'))).toBe(true);

    // Changed while reading (exit 1): member kept, warning names it, not catalogued.
    const changedWarnings: string[] = [];
    const changedSummaries: PathSourceFetchSummary[] = [];
    const changedItems: string[] = [];
    const changedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 1,
        stdout: tarFor(['a.txt']),
        stderr: 'tar: a.txt: file changed as we read it\n',
      }),
    });
    for await (const item of changedAdapter.fetch(['a.txt'], {
      onWarning: (message) => changedWarnings.push(message),
      onCompletion: (summary) => changedSummaries.push(summary),
    })) {
      changedItems.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') expect((await readAll(item.data)).toString()).toBe('alpha');
    }
    expect(changedItems).toEqual(['file:a.txt']);
    expect(changedSummaries[0]).toEqual({ vanishedPaths: [], changedPaths: ['a.txt'] });
    expect(changedWarnings.some((w) => w.includes('a.txt changed'))).toBe(true);

    // Shrank while reading also classifies as changed.
    const shrankSummaries: PathSourceFetchSummary[] = [];
    const shrankAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 1,
        stdout: tarFor(['a.txt']),
        stderr: 'tar: a.txt: File shrank by 2 bytes; padding with zeros\n',
      }),
    });
    for await (const item of shrankAdapter.fetch(['a.txt'], {
      onCompletion: (summary) => shrankSummaries.push(summary),
    })) {
      if (item.kind === 'file') await readAll(item.data);
    }
    expect(shrankSummaries[0]).toEqual({ vanishedPaths: [], changedPaths: ['a.txt'] });

    // Permission denied: always fails with tar stderr.
    const deniedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 2,
        stdout: Buffer.alloc(0),
        stderr:
          'tar: a.txt: Cannot stat: Permission denied\n' +
          'tar: Exiting with failure status due to previous errors\n',
      }),
    });
    await expect(collect(deniedAdapter.fetch(['a.txt']))).rejects.toThrow(
      /Remote tar fetch failed \(exit 2\).*Permission denied/s
    );

    // Exit 2 with a vanished file and a changed file in the same run is accepted:
    // the vanished one is omitted, the changed one kept (and not catalogued).
    const mixedSummaries: PathSourceFetchSummary[] = [];
    const mixedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 2,
        stdout: tarFor(['a.txt']),
        stderr:
          'tar: gone.txt: Cannot stat: No such file or directory\n' +
          'tar: a.txt: file changed as we read it\n' +
          'tar: Exiting with failure status due to previous errors\n',
      }),
    });
    const mixedItems: string[] = [];
    for await (const item of mixedAdapter.fetch(['a.txt', 'gone.txt'], {
      onCompletion: (summary) => mixedSummaries.push(summary),
    })) {
      mixedItems.push(`${item.kind}:${item.relPath}`);
      if (item.kind === 'file') await readAll(item.data);
    }
    expect(mixedItems).toEqual(['file:a.txt']);
    expect(mixedSummaries[0]).toEqual({ vanishedPaths: ['gone.txt'], changedPaths: ['a.txt'] });

    // Exit 2 with a vanished file plus a real error still fails.
    const vanishedAndDeniedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({
        code: 2,
        stdout: tarFor(['a.txt']),
        stderr:
          'tar: gone.txt: Cannot stat: No such file or directory\n' +
          'tar: b.txt: Cannot open: Permission denied\n' +
          'tar: Exiting with failure status due to previous errors\n',
      }),
    });
    await expect(
      collect(vanishedAndDeniedAdapter.fetch(['a.txt', 'b.txt', 'gone.txt']))
    ).rejects.toThrow(/Remote tar fetch failed \(exit 2\)/);

    // Exit 127 / fatal exit 2 / unexplained exit 1.
    const notFoundAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async (): Promise<ServerCommandResult> => ({
        code: 127,
        stdout: Buffer.alloc(0),
        stderr: 'sh: 1: tar: not found\n',
      }),
    });
    await expect(collect(notFoundAdapter.fetch(['a.txt']))).rejects.toThrow(
      /Remote tar fetch failed \(exit 127\).*tar: not found/s
    );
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
    const unexplainedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: '' }),
    });
    await expect(collect(unexplainedAdapter.fetch(['a.txt']))).rejects.toThrow(
      /Remote tar fetch failed \(exit 0\)/
    );

    // Spawn error.
    const spawnAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async (): Promise<ServerCommandResult> => ({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: '',
        spawnError: new Error('spawn ssh ENOENT'),
      }),
    });
    await expect(collect(spawnAdapter.fetch(['a.txt']))).rejects.toThrow(/spawn ssh ENOENT/);

    // Unexpected, out-of-order and non-regular members fail.
    const unexpectedAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({ code: 0, stdout: tarFor(['a.txt', 'b.txt']), stderr: '' }),
    });
    await expect(collect(unexpectedAdapter.fetch(['a.txt']))).rejects.toThrow(
      /unexpected member "b.txt"/
    );
    const outOfOrderAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({ code: 0, stdout: tarFor(['a.txt', 'b.txt']), stderr: '' }),
    });
    await expect(collect(outOfOrderAdapter.fetch(['b.txt', 'a.txt']))).rejects.toThrow(
      /out-of-order member "b.txt"/
    );
    await fs.mkdir(path.join(dir, 'subdir'), { recursive: true });
    const nonRegularAdapter = createServerPathSourceAdapter({
      remotePath: '/srv/data',
      runCommand: async () => ({ code: 0, stdout: tarFor(['subdir']), stderr: '' }),
    });
    await expect(collect(nonRegularAdapter.fetch(['subdir']))).rejects.toThrow(
      /non-regular member "subdir"/
    );
  });
});
