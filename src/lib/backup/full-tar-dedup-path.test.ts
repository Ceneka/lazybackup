import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { chunkManifestName } from '@/lib/dedup/manifest';
import { landChunkedArtifact } from '@/lib/dedup/land';
import { materializeChunkedArtifact } from '@/lib/dedup/materialize';
import { createLocalChunkStore, type LocalChunkStore } from '@/lib/dedup/store';
import { tarMembers } from '@/lib/dedup/tar-reader';
import { streamCommandOutput, type StreamingRemoteOutput } from '@/lib/ssh/stream-command';
import type { DedupLandingMembersFactory } from './dedup-landing';
import {
  buildFullTarCommand,
  buildHardlinkTarCommand,
  createFullTarPathProducer,
  evaluateSourceTarExit,
  normalizeSourceMemberName,
  type FullTarCommandRunner,
  type FullTarSource,
} from './full-tar-dedup-path';
import { createIncrementalPathProducer } from './incremental-dedup-path';
import { createLocalPathSourceAdapter } from './incremental-path-source';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-fulltar-test-'));
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

let dirCounter = 0;
async function freshDir(label: string): Promise<string> {
  dirCounter += 1;
  const dir = path.join(root, `${label}-${dirCounter}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function makeBytes(size: number, seed: number): Buffer {
  const out = Buffer.allocUnsafe(size);
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

const NON_UTF8 = Buffer.from([0x6e, 0x6f, 0x6e, 0x2d, 0xff, 0xfe, 0x2e, 0x62, 0x69, 0x6e]); // "non-\xff\xfe.bin"
const LONG_DIR = 'd'.repeat(80);
const LONG_FILE = `${'f'.repeat(90)}.txt`;

function hasCommand(name: string): boolean {
  try {
    execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const HAS_GNU_TAR = (() => {
  try {
    return /GNU tar/.test(execFileSync('tar', ['--version']).toString());
  } catch {
    return false;
  }
})();
const HAS_BUSYBOX = hasCommand('busybox');
const HAS_MKFIFO = hasCommand('mkfifo');

/**
 * Rich source tree: nested dirs, long names, symlinks, a hard-link pair, an
 * empty dir, an empty file, a non-UTF-8 name, excluded entries and a fifo.
 */
async function buildRichTree(options: { nonUtf8?: boolean; fifo?: boolean } = {}): Promise<string> {
  const src = await freshDir('src');
  await fs.mkdir(path.join(src, 'nested', 'a', 'b'), { recursive: true });
  await fs.writeFile(path.join(src, 'nested', 'a', 'b', 'deep.txt'), 'deep\n');
  await fs.writeFile(path.join(src, 'big.bin'), makeBytes(700 * 1024, 7));
  await fs.writeFile(path.join(src, 'empty-file'), '');
  await fs.mkdir(path.join(src, 'empty-dir'));
  await fs.mkdir(path.join(src, LONG_DIR));
  await fs.writeFile(path.join(src, LONG_DIR, LONG_FILE), 'long filename payload\n');
  await fs.symlink('nested/a/b/deep.txt', path.join(src, 'link-to-deep'));
  await fs.symlink(`${LONG_DIR}/${LONG_FILE}`, path.join(src, 'link-long'));
  await fs.writeFile(path.join(src, 'hard-a.bin'), makeBytes(200 * 1024, 9));
  await fs.link(path.join(src, 'hard-a.bin'), path.join(src, 'nested', 'hard-b.bin'));
  await fs.mkdir(path.join(src, 'cache'));
  await fs.writeFile(path.join(src, 'cache', 'skip.bin'), 'cached\n');
  await fs.writeFile(path.join(src, 'debug.log'), 'excluded\n');
  await fs.writeFile(path.join(src, 'keep.log.txt'), 'kept\n');
  if (options.nonUtf8) {
    await fs.writeFile(Buffer.concat([Buffer.from(`${src}/`), NON_UTF8]), 'binary name\n');
  }
  if (options.fifo) {
    execFileSync('mkfifo', [path.join(src, 'pipe')]);
  }
  return src;
}

const EXCLUDES = ['cache/', '*.log'];

type TreeEntry = { type: 'file' | 'dir' | 'symlink'; sha256?: string; target?: string; mode?: number };

/** Walk a tree with raw (Buffer) names; keys are hex-free display + raw hex for exactness. */
async function snapshotTree(dir: string): Promise<Map<string, TreeEntry>> {
  const out = new Map<string, TreeEntry>();
  const walk = async (abs: Buffer, rel: Buffer): Promise<void> => {
    const names = (await fs.readdir(abs, { encoding: 'buffer' })) as Buffer[];
    for (const name of names) {
      const childAbs = Buffer.concat([abs, Buffer.from('/'), name]);
      const childRel = rel.length ? Buffer.concat([rel, Buffer.from('/'), name]) : name;
      const key = childRel.toString('hex');
      const st = await fs.lstat(childAbs);
      if (st.isSymbolicLink()) {
        out.set(key, { type: 'symlink', target: (await fs.readlink(childAbs, { encoding: 'buffer' })).toString('hex') });
      } else if (st.isDirectory()) {
        out.set(key, { type: 'dir' });
        await walk(childAbs, childRel);
      } else if (st.isFile()) {
        out.set(key, {
          type: 'file',
          sha256: createHash('sha256').update(await fs.readFile(childAbs)).digest('hex'),
          mode: st.mode & 0o7777,
        });
      }
    }
  };
  await walk(Buffer.from(dir), Buffer.alloc(0));
  return out;
}

function expectedAfterExcludes(tree: Map<string, TreeEntry>): Map<string, TreeEntry> {
  const out = new Map<string, TreeEntry>();
  for (const [key, entry] of tree) {
    const rel = Buffer.from(key, 'hex').toString('utf8');
    if (rel === 'cache' || rel.startsWith('cache/') || rel.endsWith('.log')) continue;
    out.set(key, entry);
  }
  return out;
}

async function shimDir(flavour: 'gnu' | 'gnu-pax' | 'busybox'): Promise<string | null> {
  if (flavour === 'gnu') return null;
  const dir = await freshDir(`shim-${flavour}`);
  const script =
    flavour === 'gnu-pax'
      ? `#!/bin/sh\nexec ${execFileSync('sh', ['-c', 'command -v tar']).toString().trim()} --format=pax "$@"\n`
      : '#!/bin/sh\nexec busybox tar "$@"\n';
  await fs.writeFile(path.join(dir, 'tar'), script, { mode: 0o755 });
  if (flavour === 'busybox') {
    await fs.writeFile(path.join(dir, 'gzip'), '#!/bin/sh\nexec busybox gzip "$@"\n', { mode: 0o755 });
  }
  return dir;
}

function localRunner(shim: string | null, calls?: string[]): FullTarCommandRunner {
  return (options) => {
    calls?.push(options.command);
    const env = shim ? ['env', `PATH=${shim}:${process.env.PATH ?? ''}`] : [];
    return streamCommandOutput({
      argv: [...env, 'sh', '-c', options.command],
      stdin: options.stdin,
      signal: options.signal,
      stderrLimit: options.stderrLimit,
      label: options.label,
    });
  };
}

async function landMembers(
  factory: DedupLandingMembersFactory,
  store: LocalChunkStore,
  archiveName = 'tree.tar.gz'
) {
  const produced = factory({ keyFingerprint: 'none', encrypted: false });
  return landChunkedArtifact({
    input: { kind: 'members', produce: produced.produce, extraLog: produced.extraLog },
    archiveName,
    store,
    manifestRelPath: chunkManifestName(archiveName),
    encryption: null,
  });
}

async function materializeAndExtract(store: LocalChunkStore, archiveName: string): Promise<string> {
  const outDir = await freshDir('materialized');
  const materialized = await materializeChunkedArtifact({
    store,
    manifestRelPath: chunkManifestName(archiveName),
    outputDir: outDir,
  });
  const extractDir = await freshDir('extract');
  execFileSync('tar', ['-xzf', materialized.localPath, '-C', extractDir]);
  return extractDir;
}

describe('tar-reader on real archives', () => {
  test.skipIf(!HAS_GNU_TAR)('reads GNU long names, pax paths, symlinks, hardlinks and raw non-UTF-8 bytes', async () => {
    const src = await buildRichTree({ nonUtf8: true });
    for (const format of ['gnu', 'pax'] as const) {
      const args = [`--format=${format}`];
      const tarBytes = execFileSync('tar', ['-cf', '-', ...args, '.'], {
        cwd: src,
        maxBuffer: 64 * 1024 * 1024,
      });
      const seen = new Map<string, { type: string; link: string; size: number }>();
      for await (const member of tarMembers((async function* () { yield tarBytes; })(), { ignoreZeros: true })) {
        let size = 0;
        for await (const chunk of member.data) size += chunk.length;
        seen.set(normalizeSourceMemberName(member.header.nameBytes).toString('hex'), {
          type: member.header.type,
          link: member.header.linknameBytes.toString('utf8'),
          size,
        });
      }
      const key = (rel: string | Buffer) => Buffer.from(rel as never).toString('hex');
      expect(seen.get('')!.type).toBe('directory');
      expect(seen.get(key(`${LONG_DIR}/${LONG_FILE}`))).toMatchObject({ type: 'file', size: 22 });
      expect(seen.get(key('link-to-deep'))).toMatchObject({ type: 'symlink', link: 'nested/a/b/deep.txt' });
      expect(seen.get(key('link-long'))).toMatchObject({ type: 'symlink', link: `${LONG_DIR}/${LONG_FILE}` });
      expect(seen.get(key('empty-dir'))!.type).toBe('directory');
      expect(seen.get(key('empty-file'))).toMatchObject({ type: 'file', size: 0 });
      expect(seen.get(key(NON_UTF8))).toMatchObject({ type: 'file', size: 12 });
      const hard = [seen.get(key('hard-a.bin'))!, seen.get(key('nested/hard-b.bin'))!];
      expect(hard.map((h) => h.type).sort()).toEqual(['file', 'hardlink']);
      expect(hard.find((h) => h.type === 'hardlink')!.size).toBe(0);
    }
  });

  test('applies pax size/mtime/uid records and flags GNU.sparse members', async () => {
    const { buildTarHeaderBlocks } = await import('@/lib/dedup/tar-writer');
    const record = (key: string, value: string) => {
      let len = key.length + value.length + 3;
      for (;;) {
        const line = `${len} ${key}=${value}\n`;
        if (Buffer.byteLength(line) === len) return line;
        len = Buffer.byteLength(line);
      }
    };
    const pax = Buffer.from(record('path', 'x/pax-name.txt') + record('mtime', '1700000123.75') + record('uid', '4000000') + record('GNU.sparse.major', '1'));
    const paxHeader = buildTarHeaderBlocks(
      { relPath: 'PaxHeaders', type: 'f', size: pax.length, mtime: 0, mode: 0o644, uid: 0, gid: 0, uname: '', gname: '' },
      'r'
    )[0]!;
    paxHeader[156] = 'x'.charCodeAt(0);
    // Re-checksum after changing the typeflag.
    paxHeader.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of paxHeader) sum += byte;
    paxHeader.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const padded = Buffer.alloc(Math.ceil(pax.length / 512) * 512);
    pax.copy(padded);
    const fileBlocks = buildTarHeaderBlocks(
      { relPath: 'short', type: 'f', size: 3, mtime: 1, mode: 0o600, uid: 1, gid: 1, uname: 'u', gname: 'g' },
      'r'
    );
    const data = Buffer.alloc(512);
    data.write('abc');
    const stream = Buffer.concat([paxHeader, padded, ...fileBlocks, data, Buffer.alloc(1024)]);
    const members = [];
    for await (const member of tarMembers((async function* () { yield stream; })())) {
      members.push(member.header);
    }
    expect(members).toHaveLength(1);
    expect(members[0]!.name).toBe('x/pax-name.txt');
    expect(members[0]!.mtime).toBe(1700000123);
    expect(members[0]!.uid).toBe(4000000);
    expect(members[0]!.sparse).toBe(true);
  });
});

describe('source tar exit policy', () => {
  test('exit 0 succeeds; notices become warnings', () => {
    const result = evaluateSourceTarExit(0, null, 'tar: ./sock: socket ignored\n');
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
  });

  test('exit 1 accepted only for changed/vanished notices', () => {
    expect(evaluateSourceTarExit(1, null, 'tar: ./a: file changed as we read it\n').ok).toBe(true);
    expect(
      evaluateSourceTarExit(1, null, 'tar: ./a: file changed as we read it\ntar: ./b: Cannot open: Permission denied\n').ok
    ).toBe(false);
    expect(evaluateSourceTarExit(1, null, '').ok).toBe(false);
  });

  test('exit 2 accepted for vanished files only', () => {
    const vanished = evaluateSourceTarExit(
      2,
      null,
      "tar: ./gone: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n"
    );
    expect(vanished.ok).toBe(true);
    expect(vanished.vanished).toBe(1);
    // BusyBox words it differently (TAR-10).
    const busybox = 'tar: ./s1: No such file or directory\ntar: error exit delayed from previous errors\n';
    expect(evaluateSourceTarExit(1, null, busybox)).toMatchObject({ ok: true, vanished: 1 });
    expect(evaluateSourceTarExit(1, null, `tar: short read\n${busybox}`).ok).toBe(false);
    expect(evaluateSourceTarExit(2, null, 'sh: cd: /x: No such file or directory\n').ok).toBe(false);
    expect(evaluateSourceTarExit(2, null, 'tar: boom\n').ok).toBe(false);
  });

  test('gzip failure / signal / other codes fail', () => {
    expect(evaluateSourceTarExit(125, null, 'lazybackup: gzip failed (exit 1)').ok).toBe(false);
    expect(evaluateSourceTarExit(0, 'SIGKILL', '').ok).toBe(false);
  });
});

describe('full-tar fallback landing', () => {
  const flavours: Array<{ flavour: 'gnu' | 'gnu-pax' | 'busybox'; gzip: boolean; enabled: boolean }> = [
    { flavour: 'gnu', gzip: false, enabled: HAS_GNU_TAR },
    { flavour: 'gnu', gzip: true, enabled: HAS_GNU_TAR },
    { flavour: 'gnu-pax', gzip: false, enabled: HAS_GNU_TAR },
    { flavour: 'busybox', gzip: true, enabled: HAS_BUSYBOX },
    { flavour: 'busybox', gzip: false, enabled: HAS_BUSYBOX },
  ];

  for (const { flavour, gzip, enabled } of flavours) {
    test.skipIf(!enabled)(
      `${flavour} tar (${gzip ? 'gzip' : 'plain'} wire) lands a tree that restores byte for byte`,
      async () => {
        const src = await buildRichTree({ nonUtf8: true, fifo: HAS_MKFIFO });
        const expected = expectedAfterExcludes(await snapshotTree(src));
        const shim = await shimDir(flavour);
        const calls: string[] = [];
        const store = createLocalChunkStore({ baseDir: await freshDir('dest') });
        const producer = createFullTarPathProducer({
          rootName: 'rich',
          source: { kind: 'local', sourcePath: src, rootType: 'directory', gzip, run: localRunner(shim, calls) },
          excludePatterns: EXCLUDES,
        });
        const landed = await landMembers(producer.factory, store);
        expect(landed.log).toContain('Hardlinks stored as separate files: 1');
        expect(landed.log).toMatch(/Full source tar: \d+ entries, \d+ files \(.+\) read, \d+ excluded/);
        if (HAS_MKFIFO) expect(landed.log).toContain('1 special files skipped');
        expect(landed.log).toContain(gzip ? 'wire: gzip' : 'wire: uncompressed');
        // Main pass + one hard-link pass.
        expect(calls).toHaveLength(2);
        if (gzip) expect(calls[0]).toContain('gzip -c');

        const extracted = await materializeAndExtract(store, 'tree.tar.gz');
        expect((await fs.readdir(extracted))).toEqual(['rich']);
        const restored = await snapshotTree(path.join(extracted, 'rich'));
        expect([...restored.keys()].sort()).toEqual([...expected.keys()].sort());
        for (const [key, entry] of expected) {
          const got = restored.get(key)!;
          expect({ key, type: got.type, sha256: got.sha256, target: got.target }).toEqual({
            key,
            type: entry.type,
            sha256: entry.sha256,
            target: entry.target,
          });
        }
        // The non-UTF-8 name survived byte for byte (no U+FFFD).
        expect(restored.has(NON_UTF8.toString('hex'))).toBe(true);
      },
      60_000
    );
  }

  test.skipIf(!HAS_GNU_TAR)('an unchanged tree landed incrementally then via the fallback reuses every chunk', async () => {
    const src = await buildRichTree({ nonUtf8: false, fifo: false });
    const store = createLocalChunkStore({ baseDir: await freshDir('dest') });
    const catalogDir = await freshDir('catalog');
    const adapter = createLocalPathSourceAdapter({ rootPath: src });
    const listing = await adapter.list({ excludePatterns: EXCLUDES });
    const incremental = createIncrementalPathProducer({
      configId: 'cfg-eq',
      rootName: 'rich',
      destinationKey: 'local:test',
      adapter,
      listing,
      excludePatterns: EXCLUDES,
      catalog: { catalogDir },
    });
    const first = await landMembers(incremental.factory, store, 'a.tar.gz');
    expect(first.stats.newChunks).toBeGreaterThan(0);

    const fallback = createFullTarPathProducer({
      rootName: 'rich',
      source: { kind: 'local', sourcePath: src, rootType: 'directory', gzip: false, run: localRunner(null) },
      excludePatterns: EXCLUDES,
    });
    const second = await landMembers(fallback.factory, store, 'b.tar.gz');
    expect(second.stats.newChunks).toBe(0);
    expect(second.stats.newStoredBytes).toBe(0);
    expect(second.stats.chunks).toBe(first.stats.chunks);
  });

  test.skipIf(!HAS_GNU_TAR)('single-file source lands as one member named after the root (incremental layout)', async () => {
    const dir = await freshDir('single');
    const file = path.join(dir, 'report.csv');
    await fs.writeFile(file, makeBytes(150 * 1024, 3));
    const store = createLocalChunkStore({ baseDir: await freshDir('dest') });
    const producer = createFullTarPathProducer({
      rootName: 'report.csv',
      source: { kind: 'local', sourcePath: file, rootType: 'file', gzip: true, run: localRunner(null) },
      excludePatterns: [],
    });
    await landMembers(producer.factory, store, 'single.tar.gz');
    const extracted = await materializeAndExtract(store, 'single.tar.gz');
    expect(await fs.readdir(extracted)).toEqual(['report.csv']);
    expect((await fs.readFile(path.join(extracted, 'report.csv'))).equals(await fs.readFile(file))).toBe(true);
  });

  test('a tar that exits non-zero after streaming writes no manifest', async () => {
    const src = await freshDir('fail-src');
    await fs.writeFile(path.join(src, 'a.txt'), 'hello\n');
    const tarBytes = execFileSync('tar', ['-cf', '-', '.'], { cwd: src });
    const failing: FullTarCommandRunner = async () => {
      const handle: StreamingRemoteOutput = {
        stdout: (async function* () {
          yield tarBytes;
        })(),
        completion: Promise.resolve({
          code: 2,
          signal: null,
          stderr: 'tar: ./b.txt: Cannot open: Permission denied',
          spawnError: null,
        }),
        kill: () => {},
      };
      return handle;
    };
    const destDir = await freshDir('dest');
    const store = createLocalChunkStore({ baseDir: destDir });
    const producer = createFullTarPathProducer({
      rootName: 'x',
      source: { kind: 'server', sourcePath: '/srv/x', rootType: 'directory', gzip: false, run: failing },
      excludePatterns: [],
    });
    await expect(landMembers(producer.factory, store)).rejects.toThrow(
      /Source tar stream failed \(exit 2\): tar: \.\/b\.txt: Cannot open: Permission denied/
    );
    await expect(fs.stat(path.join(destDir, chunkManifestName('tree.tar.gz')))).rejects.toThrow();
  });

  test('abort kills the source tar', async () => {
    let killed = false;
    const controller = new AbortController();
    const hanging: FullTarCommandRunner = async (options) => ({
      stdout: (async function* () {
        await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve(), { once: true }));
        options.signal.throwIfAborted();
      })(),
      completion: new Promise(() => {}),
      kill: () => {
        killed = true;
      },
    });
    const store = createLocalChunkStore({ baseDir: await freshDir('dest') });
    const producer = createFullTarPathProducer({
      rootName: 'x',
      source: { kind: 'server', sourcePath: '/srv/x', rootType: 'directory', gzip: true, run: hanging },
      excludePatterns: [],
    });
    const produced = producer.factory({ keyFingerprint: 'none', encrypted: false });
    const landing = landChunkedArtifact({
      input: { kind: 'members', produce: produced.produce },
      archiveName: 'tree.tar.gz',
      store,
      manifestRelPath: chunkManifestName('tree.tar.gz'),
      encryption: null,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error('Cancelled by user')), 50);
    await expect(landing).rejects.toThrow();
    expect(killed).toBe(true);
  });

  test('backslashes in a name are read literally by the per-file tars (TAR-3)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-tar-literal-'));
    try {
      const name = 'win\\new\\t.txt';
      await fs.writeFile(path.join(dir, name), 'data');
      const { execFileSync } = await import('child_process');
      const single = buildFullTarCommand({
        kind: 'local',
        sourcePath: path.join(dir, name),
        rootType: 'file',
        gzip: false,
      });
      const links = buildHardlinkTarCommand({ kind: 'local', sourcePath: dir, gzip: false });
      for (const [command, input] of [[single, ''], [links, `./${name}\n`]] as const) {
        const tar = execFileSync('sh', ['-c', command], { input });
        expect(tar.subarray(0, 100).toString().replace(/\0+$/, '')).toBe(`./${name}`);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('server commands quote the path and keep tar status through gzip', () => {
    const source: Pick<FullTarSource, 'kind' | 'sourcePath' | 'rootType' | 'gzip'> = {
      kind: 'server',
      sourcePath: "~/data/it's here",
      rootType: 'directory',
      gzip: true,
    };
    const command = buildFullTarCommand(source);
    expect(command).toContain(`cd -- "$HOME"/'data/it'\\''s here' || exit 2`);
    expect(command).toContain('LC_ALL=C tar -cf - .');
    expect(command).toContain('| gzip -c');
    expect(command).toContain('exit "$ec"');
    const single = buildFullTarCommand({ kind: 'server', sourcePath: '/srv/one.db', rootType: 'file', gzip: false });
    expect(single).toBe(`cd -- '/srv' && { LC_ALL=C tar -cf - './one.db'; }`);
  });
});
