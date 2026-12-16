import { describe, expect, test } from 'bun:test';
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

  test('double-star patterns cross directories and may match zero directories', () => {
    const matches = createExcludeMatcher(['**/cache', 'a/**/b']);
    expect(matches('cache', true)).toBe(true);
    expect(matches('x/cache', true)).toBe(true);
    expect(matches('a/b', true)).toBe(true);
    expect(matches('a/x/y/b', true)).toBe(true);
    expect(matches('a/x/b/file', false)).toBe(true);
    expect(matches('aa/b', true)).toBe(false);
  });

  test('trailing /*** matches the directory and its subtree', () => {
    const matches = createExcludeMatcher(['logs/***']);
    expect(matches('logs', true)).toBe(true);
    expect(matches('x/logs', true)).toBe(true);
    expect(matches('x/logs/app.log', false)).toBe(true);
    expect(matches('logs', false)).toBe(false);
  });
});
