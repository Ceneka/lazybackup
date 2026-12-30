import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  buildRemoteIncludePathsCommand,
  buildRemoteIncludePathsScript,
  checkIncludePaths,
  evaluateIncludePathsProbe,
  parseRemoteIncludePathsResult,
  probeLocalIncludePaths,
} from './include-paths-guard';
import { isNonRetryableFailure } from '@/lib/scheduler/retry-policy';

function runRemoteScript(remotePath: string, paths: string[]) {
  const script = buildRemoteIncludePathsScript(remotePath);
  const result = spawnSync('sh', ['-c', script], {
    input: paths.length ? `${paths.join('\n')}\n` : '',
    encoding: 'utf8',
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('probeLocalIncludePaths', () => {
  test('reports existing paths, missing paths, file roots and symlink parents', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-include-probe-'));
    try {
      await fs.mkdir(path.join(root, 'public/sub'), { recursive: true });
      await fs.writeFile(path.join(root, 'public/sub/file.txt'), 'x');
      await fs.writeFile(path.join(root, 'file.txt'), 'x');
      await fs.symlink('public', path.join(root, 'linkdir'));
      await fs.symlink('missing-target', path.join(root, 'dangling'));

      expect(await probeLocalIncludePaths(root, ['public', 'file.txt', 'dangling'])).toEqual({
        state: 'ok',
      });
      expect(await probeLocalIncludePaths(root, ['public', 'missing', 'nope/x'])).toEqual({
        state: 'missing',
        paths: ['missing', 'nope/x'],
      });
      expect(await probeLocalIncludePaths(root, ['public', 'linkdir/sub', 'file.txt'])).toEqual({
        state: 'symlink-parent',
        path: 'linkdir/sub',
        parent: 'linkdir',
      });
      expect(
        await probeLocalIncludePaths(path.join(root, 'file.txt'), ['public'])
      ).toEqual({
        state: 'not-folder',
        sourcePath: path.join(root, 'file.txt'),
      });
      expect((await probeLocalIncludePaths(path.join(root, 'absent'), ['public'])).state).toBe(
        'unknown'
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('remote include path probe', () => {
  test('checks all paths in one sh command with tricky names and symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-include-remote-'));
    try {
      const names = [
        'public',
        "space dir/f g.txt",
        "quote'and\$dollar/`tick`.txt",
        '[x]/star*.txt',
        'back\\slash/f.txt',
        '-dash/file.txt',
        'café/f.txt',
      ];
      for (const rel of names) {
        const full = path.join(root, rel);
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, 'x');
      }
      await fs.symlink('public', path.join(root, 'linkdir'));
      const includePaths = [
        ...names,
        'missing',
        'linkdir/sub',
        'public/missing.txt',
      ];
      const result = await checkIncludePaths({
        sourceKind: 'server',
        sourcePath: root,
        includePaths,
        remoteExec: async (command, stdin) => {
          const out = spawnSync('sh', ['-c', command], { input: stdin, encoding: 'utf8' });
          return {
            code: out.status,
            stdout: out.stdout,
            stderr: out.stderr,
          };
        },
      });
      // The symlink parent is reported first (before later missing paths).
      expect(result).toEqual({
        state: 'symlink-parent',
        path: 'linkdir/sub',
        parent: 'linkdir',
      });

      const missing = await checkIncludePaths({
        sourceKind: 'server',
        sourcePath: root,
        includePaths: [...names, 'missing', 'public/missing.txt'],
        remoteExec: async (command, stdin) => {
          const out = spawnSync('sh', ['-c', command], { input: stdin, encoding: 'utf8' });
          return { code: out.status, stdout: out.stdout, stderr: out.stderr };
        },
      });
      expect(missing).toEqual({ state: 'missing', paths: ['missing', 'public/missing.txt'] });

      const ok = await checkIncludePaths({
        sourceKind: 'server',
        sourcePath: root,
        includePaths: names,
        remoteExec: async (command, stdin) => {
          const out = spawnSync('sh', ['-c', command], { input: stdin, encoding: 'utf8' });
          return { code: out.status, stdout: out.stdout, stderr: out.stderr };
        },
      });
      expect(ok).toEqual({ state: 'ok' });

      const fileRoot = path.join(root, "quote'and$dollar", '`tick`.txt');
      expect(
        await checkIncludePaths({
          sourceKind: 'server',
          sourcePath: fileRoot,
          includePaths: ['x'],
          remoteExec: async (command, stdin) => {
            const out = spawnSync('sh', ['-c', command], { input: stdin, encoding: 'utf8' });
            return { code: out.status, stdout: out.stdout, stderr: out.stderr };
          },
        })
      ).toEqual({ state: 'not-folder', sourcePath: fileRoot });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('builds one command and sends paths over stdin', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-include-cmd-'));
    try {
      await fs.mkdir(path.join(root, 'a'));
      const command = buildRemoteIncludePathsCommand(root);
      expect(command.startsWith('sh -lc ')).toBe(true);
      const script = buildRemoteIncludePathsScript(root);
      expect(script).toContain('while IFS= read -r rel');
      const out = runRemoteScript(root, ['a', 'b']);
      expect(out.code).toBe(0);
      expect(out.stdout.trim().split('\n')).toEqual(['K', 'M']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('reports unreadable/missing root and malformed output as unknown', () => {
    expect(
      parseRemoteIncludePathsResult({ code: 0, stdout: 'R\n', stderr: '' }, ['a'])
    ).toEqual({ state: 'unknown', reason: 'could not read the source folder on the server' });
    expect(
      parseRemoteIncludePathsResult({ code: 0, stdout: 'K\n', stderr: '' }, ['a', 'b'])
    ).toEqual({
      state: 'unknown',
      reason: 'unexpected output from the include-path check on the server',
    });
    expect(
      parseRemoteIncludePathsResult({ code: 255, stdout: '', stderr: 'ssh: no route\n' }, ['a'])
    ).toEqual({ state: 'unknown', reason: 'SSH command failed: ssh: no route' });
  });
});

describe('evaluateIncludePathsProbe', () => {
  test('missing paths fail with a capped list and stay retryable', () => {
    const paths = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const verdict = evaluateIncludePathsProbe(
      { state: 'missing', paths },
      { allowEmptySource: false }
    );
    expect(verdict.warning).toBeNull();
    expect(verdict.error).toContain(
      'Only these folders: not found in the source: p0, p1, p2, p3, p4, p5, p6, p7, p8, p9 and 2 more'
    );
    expect(verdict.error).toContain('Nothing was changed at the destination.');
    expect(isNonRetryableFailure(verdict.error)).toBe(false);
  });

  test('allowEmptySource only warns for missing paths', () => {
    const verdict = evaluateIncludePathsProbe(
      { state: 'missing', paths: ['public'] },
      { allowEmptySource: true }
    );
    expect(verdict.error).toBeNull();
    expect(verdict.warning).toContain('not found in the source: public');
    expect(verdict.warning).toContain('empty source is allowed');
  });

  test('symlink parents and single-file sources fail clearly; unknown warns', () => {
    const symlink = evaluateIncludePathsProbe(
      { state: 'symlink-parent', path: 'link/sub', parent: 'link' },
      { allowEmptySource: false }
    );
    expect(symlink.error).toContain('symbolic link (link)');
    expect(symlink.error).toContain('Nothing was changed at the destination.');
    const file = evaluateIncludePathsProbe(
      { state: 'not-folder', sourcePath: '/srv/file.txt' },
      { allowEmptySource: false }
    );
    expect(file.error).toContain('single file');
    const unknown = evaluateIncludePathsProbe(
      { state: 'unknown', reason: 'permission denied' },
      { allowEmptySource: false }
    );
    expect(unknown.error).toBeNull();
    expect(unknown.warning).toContain('permission denied');
    expect(
      evaluateIncludePathsProbe({ state: 'ok' }, { allowEmptySource: false })
    ).toEqual({ error: null, warning: null });
  });
});
