import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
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


describe('rsync differential (skipped when rsync is unavailable)', () => {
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
