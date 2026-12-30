import { describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  composeSourceFilters,
  includePathRules,
  MAX_INCLUDE_PATHS,
  parseIncludePaths,
} from './include-paths';
import { createExcludeMatcher } from './exclude-patterns';

describe('parseIncludePaths', () => {
  test('normalizes lines, relative paths and absolute paths under the source', () => {
    const raw = [
      '',
      './public//',
      '/srv/volumes/a/./b/',
      '/srv/volumes/public/nested',
      'public',
      'a/b',
      '',
    ].join('\r\n');
    expect(parseIncludePaths(raw, '/srv/volumes/')).toEqual(['public', 'a/b']);
  });

  test('drops duplicates and paths covered by a selected ancestor', () => {
    expect(parseIncludePaths('a/b\na\na/b/c\nc/d\nc\n', '/srv')).toEqual(['a', 'c']);
  });

  test('empty / blank input becomes no selection', () => {
    expect(parseIncludePaths(null, '/srv')).toEqual([]);
    expect(parseIncludePaths('', '/srv')).toEqual([]);
    expect(parseIncludePaths('\n\r\n\n', '/srv')).toEqual([]);
  });

  test('rejects invalid paths with clear messages', () => {
    expect(() => parseIncludePaths('/etc/passwd', '/srv/volumes')).toThrow(/outside the source folder/);
    expect(() => parseIncludePaths('../etc', '/srv/volumes')).toThrow(/"\.\."/);
    expect(() => parseIncludePaths('a/../b', '/srv/volumes')).toThrow(/"\.\."/);
    expect(() => parseIncludePaths('a\0b', '/srv/volumes')).toThrow(/NUL byte/);
    expect(() => parseIncludePaths('/srv/volumes', '/srv/volumes')).toThrow(/source folder itself/);
    expect(() => parseIncludePaths('.', '/srv/volumes')).toThrow(/source folder itself/);
    expect(() => parseIncludePaths('./', '/srv/volumes')).toThrow(/source folder itself/);
    expect(() => parseIncludePaths('/abs', 'relative/src')).toThrow(/absolute path/);
  });

  test('caps the number of selected paths at 200', () => {
    const many = Array.from({ length: MAX_INCLUDE_PATHS + 1 }, (_, i) => `dir-${i}`);
    expect(() => parseIncludePaths(many.join('\n'), '/srv')).toThrow(/at most 200/);
    // Covered descendants do not count after pruning.
    const nested = ['top', ...Array.from({ length: MAX_INCLUDE_PATHS }, (_, i) => `top/${i}`)];
    expect(parseIncludePaths(nested.join('\n'), '/srv')).toEqual(['top']);
  });
});

describe('includePathRules', () => {
  test('compiles includes first and branch excludes afterwards', () => {
    expect(includePathRules(['a/b'])).toEqual(['+ /a/', '+ /a/b', '/a/*', '/*']);
    expect(includePathRules(['a/b/c'])).toEqual([
      '+ /a/',
      '+ /a/b/',
      '+ /a/b/c',
      '/a/b/*',
      '/a/*',
      '/*',
    ]);
    expect(includePathRules(['a/b', 'a/c'])).toEqual([
      '+ /a/',
      '+ /a/b',
      '+ /a/c',
      '/a/*',
      '/*',
    ]);
    expect(includePathRules(['public'])).toEqual(['+ /public', '/*']);
  });

  test('escapes wildcard characters and backslashes only when the pattern is wild', () => {
    expect(includePathRules(['we\\ird'])).toEqual(['+ /we\\ird', '/*']);
    expect(includePathRules(['we\\ird/f'])).toEqual([
      '+ /we\\ird/',
      '+ /we\\ird/f',
      '/we\\\\ird/*',
      '/*',
    ]);
    expect(includePathRules(['[x]'])).toEqual(['+ /\\[x\\]', '/*']);
    expect(includePathRules(['[x]/f'])).toEqual([
      '+ /\\[x\\]/',
      '+ /\\[x\\]/f',
      '/\\[x\\]/*',
      '/*',
    ]);
    expect(includePathRules(['star*'])).toEqual(['+ /star\\*', '/*']);
    expect(includePathRules(['q?'])).toEqual(['+ /q\\?', '/*']);
  });

  test('matcher honours tricky literal names', () => {
    const match = createExcludeMatcher(
      composeSourceFilters(['we\\ird', '[x]', 'star*'], [])
    );
    expect(match('we\\ird/f.txt', false)).toBe(false);
    expect(match('other/f.txt', false)).toBe(true);
    expect(match('[x]', true)).toBe(false);
    expect(match('[x]/inner.txt', false)).toBe(false);
    expect(match('[y]', true)).toBe(true);
    expect(match('star*/file', false)).toBe(false);
    expect(match('starX/file', false)).toBe(true);
  });
});

describe('composeSourceFilters', () => {
  test('returns user patterns unchanged without include paths', () => {
    const user = ['*.log', 'cache/'];
    expect(composeSourceFilters([], user)).toEqual(user);
  });

  test('puts include rules before user patterns and keeps patterns after the last !', () => {
    expect(composeSourceFilters(['public'], ['*.log'])).toEqual([
      '+ /public',
      '/*',
      '*.log',
    ]);
    expect(composeSourceFilters(['public'], ['*.log', '!', '+ keep.txt', '*.tmp'])).toEqual([
      '+ /public',
      '/*',
      '+ keep.txt',
      '*.tmp',
    ]);
  });
});

describe('rsync differential (skipped when rsync is unavailable)', () => {
  test('selected paths and excludes match real rsync on tricky names', async () => {
    const rsync = Bun.which('rsync');
    if (!rsync) return;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-include-rsync-'));
    try {
      const src = path.join(dir, 'src');
      const files = [
        'public/keep.txt',
        'public/keep.log',
        'public/sub/deep.txt',
        'public-bk/no.txt',
        'a/b/c/deep.txt',
        'a/b/other.txt',
        'a/only.txt',
        'top.txt',
        'space dir/f g.txt',
        'bracket[1]/x.txt',
        'star*dir/s*.txt',
        'q?dir/q?.txt',
        'back\\slash/b\\f.txt',
        '-dash/d.txt',
        'café/c.txt',
      ];
      for (const rel of files) {
        const full = path.join(src, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, 'x');
      }
      const selections: string[][] = [
        ['public'],
        ['a/b/c'],
        ['public', 'space dir'],
        ['bracket[1]'],
        ['star*dir'],
        ['q?dir'],
        ['back\\slash'],
        ['-dash'],
        ['café'],
        ['public/keep.txt'],
        ['public', 'a/b/c', 'star*dir'],
      ];
      const excludes: string[][] = [[], ['*.log'], ['!', '*.txt']];
      let caseIndex = 0;
      for (const selection of selections) {
        for (const userExcludes of excludes) {
          caseIndex += 1;
          const dst = path.join(dir, `dst-${caseIndex}`);
          await fs.mkdir(dst);
          const patterns = composeSourceFilters(selection, userExcludes);
          const result = Bun.spawnSync([
            rsync,
            '-an',
            '--out-format=%n',
            ...patterns.map((pattern) => `--exclude=${pattern}`),
            `${src}/`,
            `${dst}/`,
          ]);
          expect(
            result.exitCode,
            result.stderr.toString() || `${JSON.stringify(selection)}`
          ).toBe(0);
          const included = new Set(
            result.stdout
              .toString()
              .split('\n')
              .map((line) => line.trim())
              .filter((line) => line && !line.endsWith('/'))
          );
          const matcher = createExcludeMatcher(patterns);
          for (const rel of files) {
            expect(
              matcher(rel, false),
              `${JSON.stringify(selection)} ${JSON.stringify(userExcludes)} ${rel}`
            ).toBe(!included.has(rel));
          }
        }
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
