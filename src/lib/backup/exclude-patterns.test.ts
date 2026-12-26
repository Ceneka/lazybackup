import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { applicableVolumeExcludes, busyboxTarExcludes } from '@/lib/docker/volume-excludes';
import { tarMembers } from '@/lib/dedup/tar-reader';
import { createExcludeMatcher } from './exclude-patterns';

describe('createExcludeMatcher (rsync --exclude semantics)', () => {
  test('simple names match at any depth', () => {
    const matches = createExcludeMatcher(['node_modules']);
    expect(matches('node_modules', true)).toBe(true);
    expect(matches('a/node_modules', true)).toBe(true);
    expect(matches('a/node_modules/pkg/index.js', false)).toBe(true);
    expect(matches('node_modules2', true)).toBe(false);
    expect(matches('src/index.js', false)).toBe(false);
  });

  test('simple globs match the basename at any depth', () => {
    const matches = createExcludeMatcher(['*.log']);
    expect(matches('root.log', false)).toBe(true);
    expect(matches('a/nested.log', false)).toBe(true);
    expect(matches('a/log.txt', false)).toBe(false);
  });

  test('leading slash anchors the pattern to the transfer root', () => {
    const matches = createExcludeMatcher(['/build']);
    expect(matches('build', true)).toBe(true);
    expect(matches('build/out.bin', false)).toBe(true);
    expect(matches('a/build', true)).toBe(false);
    expect(matches('a/build/out.bin', false)).toBe(false);
  });

  test('trailing slash matches directories only', () => {
    const matches = createExcludeMatcher(['build/']);
    expect(matches('build', true)).toBe(true);
    expect(matches('a/build', true)).toBe(true);
    expect(matches('build/out.bin', false)).toBe(true);
    expect(matches('build', false)).toBe(false);
    expect(matches('a/build.txt', false)).toBe(false);
  });

  test('anchored directory pattern only matches the root directory', () => {
    const matches = createExcludeMatcher(['/build/']);
    expect(matches('build', true)).toBe(true);
    expect(matches('build/out.bin', false)).toBe(true);
    expect(matches('a/build', true)).toBe(false);
  });

  test('patterns with an inner slash match path suffixes on component boundaries', () => {
    const matches = createExcludeMatcher(['foo/bar']);
    expect(matches('foo/bar', true)).toBe(true);
    expect(matches('x/foo/bar', true)).toBe(true);
    expect(matches('x/foo/bar/file', false)).toBe(true);
    expect(matches('x/foo/bar.txt', false)).toBe(false);
    expect(matches('xfoobar', true)).toBe(false);
  });

  test('double-star patterns cross directories; leading **/ matches root, mid **/ needs one directory', () => {
    const matches = createExcludeMatcher(['**/cache', 'a/**/b', 'foo/**/bar', 'trail/**/dir/']);
    expect(matches('cache', true)).toBe(true);
    expect(matches('x/cache', true)).toBe(true);
    expect(matches('a/b', true)).toBe(false);
    expect(matches('a/x/b', true)).toBe(true);
    expect(matches('a/x/y/b', true)).toBe(true);
    expect(matches('a/x/b/file', false)).toBe(true);
    expect(matches('aa/b', true)).toBe(false);
    expect(matches('foo/bar', false)).toBe(false);
    expect(matches('foo/x/bar', false)).toBe(true);
    expect(matches('foo/x/y/bar', false)).toBe(true);
    expect(matches('trail/dir', true)).toBe(false);
    expect(matches('trail/x/dir', true)).toBe(true);
    expect(matches('trail/x/y/dir', true)).toBe(true);
  });

  test('trailing /*** matches the directory and its subtree', () => {
    const matches = createExcludeMatcher(['logs/***']);
    expect(matches('logs', true)).toBe(true);
    expect(matches('x/logs', true)).toBe(true);
    expect(matches('x/logs/app.log', false)).toBe(true);
    expect(matches('logs', false)).toBe(false);
  });
});


/** Every name × pattern below was also compared with rsync 3.2 by a random differential run. */
const HARD_NAMES = [
  'cache/x', 'sub/cache/x', 'win\\cache\\f.txt', 'a\\b', 'café', 'cafe', 'n1', 'nl\nend',
  '[a]', 'a/d1/f', 'keep.log', 'drop.log', 'sub/keep.log', '.hidden/f', 'x',
];
const HARD_PATTERNS: string[][] = [
  ['./cache'], ['/cache'], ['cache/'], ['cache//'], ['cache'], ['a\\b'], ['a\\*'], ['*\\\\*'],
  ['caf?'], ['caf??'], ['caf[é]'], ['n[[:digit:]]'], ['n[![:alpha:]]'], ['[a'], ['[[]a]'], ['nl*'],
  ['nl**d'], ['.*'], ['*'], ['+ keep.log', '*.log'], ['- drop.log'], ['*.log', '!'], ['a/**'],
  ['**/f'], ['a/***'], ['/sub/***'], ['[a/]*'], ['*\\'],
];

describe('patterns that used to differ from rsync', () => {
  test('`./x` matches nothing instead of every x (TAR-14)', () => {
    const matches = createExcludeMatcher(['./cache']);
    expect(matches('cache', true)).toBe(false);
    expect(matches('sub/cache', true)).toBe(false);
  });

  test('a backslash in a file name is a character, not a separator (TAR-15)', () => {
    expect(createExcludeMatcher(['cache'])('win\\cache\\f.txt')).toBe(false);
    expect(createExcludeMatcher(['a\\b'])('a\\b')).toBe(true);
    expect(createExcludeMatcher(['a\\b'])('ab')).toBe(false);
  });

  test('`?` is one byte, POSIX classes work, `+` keeps a path', () => {
    expect(createExcludeMatcher(['caf?'])('café')).toBe(false);
    expect(createExcludeMatcher(['caf??'])('café')).toBe(true);
    expect(createExcludeMatcher(['n[[:digit:]]'])('n1')).toBe(true);
    const keep = createExcludeMatcher(['+ keep.log', '*.log']);
    expect([keep('keep.log'), keep('drop.log')]).toEqual([false, true]);
  });
});

async function writeHardTree(root: string): Promise<Array<[string, boolean]>> {
  const all = new Map<string, boolean>();
  for (const rel of HARD_NAMES) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), 'x');
    const parts = rel.split('/');
    parts.forEach((_, i) => all.set(parts.slice(0, i + 1).join('/'), i < parts.length - 1));
  }
  return [...all];
}

describe('volume packs (BusyBox tar) use the same exclude semantics', () => {
  test('no pattern is tried against the root member', () => {
    expect(busyboxTarExcludes(['.*', '*', '/cache', 'cache/', 'a/b'])).toEqual([
      '*/.*', '*/*', './cache', '*/cache/*', '*/a/b',
    ]);
    expect(busyboxTarExcludes(['a\\b', '**/x', 'y/***'])).toEqual(['*/a\\\\b', '*/x', '*/y/*']);
    expect(busyboxTarExcludes(['a/**/b']).slice(0, 2)).toEqual(['*/a/*/b', '*/a/*/*/b']);
    expect(busyboxTarExcludes(['a', '+ b', 'c'])).toEqual(['*/a']);
  });

  test('BusyBox tar keeps exactly what the matcher keeps', async () => {
    const busybox = Bun.which('busybox');
    // The Ubuntu build has no --exclude; Alpine's (the pack helper) does.
    const help = busybox ? Bun.spawnSync([busybox, 'tar', '--help']) : null;
    if (!busybox || !`${help?.stdout}${help?.stderr}`.includes('--exclude')) return;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-exclude-busybox-'));
    try {
      const all = await writeHardTree(root);
      for (const patterns of HARD_PATTERNS) {
        const packed = Bun.spawnSync(
          [busybox, 'tar', 'cf', '-', ...busyboxTarExcludes(patterns).map((p) => `--exclude=${p}`), '-C', root, '.'],
          { env: { LC_ALL: 'C' } }
        );
        expect(packed.exitCode, packed.stderr.toString()).toBe(0);
        const names = new Set<string>();
        for await (const { header } of tarMembers(
          (async function* () {
            yield packed.stdout;
          })()
        )) {
          names.add(header.name.replace(/^\.\//, '').replace(/\/$/, ''));
        }
        const applied = applicableVolumeExcludes(patterns);
        const matcher = createExcludeMatcher(applied);
        for (const [rel, isDir] of all) {
          // A directory-only pattern leaves the (empty) directory itself.
          if (isDir && names.has(rel) && /\/(\*\*\*)?$/.test(applied[0] ?? '')) continue;
          expect(names.has(rel), `${JSON.stringify(patterns)} ${rel}`).toBe(!matcher(rel, isDir));
        }
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('rsync differential (skipped when rsync is unavailable)', () => {
  test('hard names and patterns match rsync', async () => {
    const rsync = Bun.which('rsync');
    if (!rsync) return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-exclude-hard-'));
    try {
      const all = await writeHardTree(path.join(dir, 'src'));
      for (const [index, patterns] of HARD_PATTERNS.entries()) {
        const dst = path.join(dir, `dst-${index}`);
        const args = patterns.map((pattern) => `--exclude=${pattern}`);
        const result = Bun.spawnSync([rsync, '-r', ...args, `${dir}/src/`, `${dst}/`]);
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const matcher = createExcludeMatcher(patterns);
        for (const [rel, isDir] of all) {
          const copied = await fs.lstat(path.join(dst, rel)).then(() => true, () => false);
          expect(copied, `${JSON.stringify(patterns)} ${rel}`).toBe(!matcher(rel, isDir));
        }
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('mid-pattern ** semantics match rsync', async () => {
    const rsync = Bun.which('rsync');
    if (!rsync) return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-exclude-rsync-'));
    try {
      const src = path.join(dir, 'src');
      const dst = path.join(dir, 'dst');
      const files = [
        'a/b',
        'a/x/b',
        'a/x/y/b',
        'foo/bar',
        'foo/x/bar',
        'foo/x/y/bar',
        'cache',
        'x/cache',
        'trail/dir',
        'trail/x/dir',
        'trail/x/y/dir',
        'keep.txt',
        'sub/keep.txt',
      ];
      for (const rel of files) {
        const full = path.join(src, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, 'x');
      }
      await fs.mkdir(dst, { recursive: true });
      const patterns = [
        '**/cache',
        'a/**/b',
        'foo/**/bar',
        'trail/**/dir/',
      ];
      const result = Bun.spawnSync([
        rsync,
        '-rn',
        '--out-format=%n',
        ...patterns.flatMap((pattern) => [`--exclude=${pattern}`]),
        `${src}/`,
        `${dst}/`,
      ]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const included = new Set(
        result.stdout
          .toString()
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && !line.endsWith('/'))
      );
      const matcher = createExcludeMatcher(patterns);
      for (const rel of files) {
        expect(matcher(rel, false), rel).toBe(!included.has(rel));
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
