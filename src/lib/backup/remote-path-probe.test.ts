import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  buildRemoteDestWritableCommand,
  buildRemotePathKindCommand,
  buildRemoteSourceReadableCommand,
  lastRemoteOutputLines,
  parseRemotePathKind,
  parseScpFallbackFileList,
  REMOTE_SOURCE_MISSING_EXIT,
  REMOTE_SOURCE_UNREADABLE_EXIT,
} from './remote-path-probe';

function runShell(
  command: string,
  cwd?: string,
  env?: Record<string, string>
): { code: number; stdout: string } {
  try {
    // The built command itself runs `sh -lc`; the test host only needs a POSIX
    // shell (Alpine's image has no bash).
    const stdout = execFileSync('sh', ['-c', command], {
      encoding: 'utf8',
      cwd,
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout };
  } catch (error) {
    const err = error as { status?: number; stdout?: string };
    return { code: err.status ?? 1, stdout: err.stdout ?? '' };
  }
}

describe('remote path probe quoting', () => {
  test('classifies directories, files, and missing paths', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-'));
    const dir = path.join(root, 'plain');
    await fs.mkdir(dir);
    const file = path.join(root, 'plain.txt');
    await fs.writeFile(file, 'x');

    expect(runShell(buildRemotePathKindCommand(dir)).stdout.trim()).toBe('dir');
    expect(runShell(buildRemotePathKindCommand(file)).stdout.trim()).toBe('file');
    expect(
      runShell(buildRemotePathKindCommand(path.join(root, 'nope'))).stdout.trim()
    ).toBe('missing');
  });

  test('handles quotes, spaces, unicode, and shell metacharacters literally', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-'));
    const names = [
      'p space',
      "p 'quote'",
      'p "double"',
      'p $dollar',
      'p `backtick`',
      'p ünïcode-日本',
      'p $(touch CANARY)',
      'p;touch CANARY',
    ];

    for (const name of names) {
      const dir = path.join(root, name);
      await fs.mkdir(dir);
      const result = runShell(buildRemotePathKindCommand(dir), root);
      expect(result.stdout.trim()).toBe('dir');
    }
    expect(await fs.readdir(root)).not.toContain('CANARY');
  });

  test('parses only known kinds', () => {
    expect(parseRemotePathKind('dir\n')).toBe('dir');
    expect(parseRemotePathKind('file')).toBe('file');
    expect(parseRemotePathKind('missing\n')).toBe('missing');
    expect(parseRemotePathKind('bash: p: No such file')).toBe('missing');
    expect(parseRemotePathKind(null)).toBe('missing');
  });

  test('expands a leading ~ on the remote host like rsync/scp', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-home-'));
    await fs.mkdir(path.join(root, 'backups'));
    try {
      expect(
        runShell(buildRemotePathKindCommand('~/backups'), undefined, { HOME: root })
          .stdout.trim()
      ).toBe('dir');
      expect(
        runShell(buildRemoteDestWritableCommand('~/new-dir'), undefined, { HOME: root }).code
      ).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('dest writable command accepts an existing path and a creatable child', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-'));
    expect(runShell(buildRemoteDestWritableCommand(root)).code).toBe(0);
    expect(
      runShell(buildRemoteDestWritableCommand(path.join(root, "new 'dir' with space")))
        .code
    ).toBe(0);
  });

  test('probe commands do not require bash on the remote host', () => {
    // Alpine/BusyBox SSH targets ship no bash. Both probes must run under a
    // POSIX `sh`, otherwise a real artifact is reported as missing.
    expect(buildRemotePathKindCommand('/srv/backups')).not.toMatch(/\bbash\b/);
    expect(buildRemoteDestWritableCommand('/srv/backups')).not.toMatch(/\bbash\b/);
    expect(buildRemotePathKindCommand('/srv/backups')).toMatch(/^sh -lc /);
    expect(buildRemoteDestWritableCommand('/srv/backups')).toMatch(/^sh -lc /);
    expect(buildRemoteSourceReadableCommand('/srv/backups')).not.toMatch(/\bbash\b/);
    expect(buildRemoteSourceReadableCommand('/srv/backups')).toMatch(/^sh -lc /);
  });
});

describe('remote source readable probe', () => {
  test('passes a listable directory and a readable file, quoting literally', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-src-'));
    try {
      const dir = path.join(root, "src 'q' $(touch CANARY)");
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'a.txt'), 'a');
      expect(runShell(buildRemoteSourceReadableCommand(dir), root).code).toBe(0);
      expect(
        runShell(buildRemoteSourceReadableCommand(path.join(dir, 'a.txt')), root).code
      ).toBe(0);
      expect(await fs.readdir(root)).not.toContain('CANARY');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('reports a missing path with its own exit status', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-src-'));
    try {
      expect(
        runShell(buildRemoteSourceReadableCommand(path.join(root, 'nope'))).code
      ).toBe(REMOTE_SOURCE_MISSING_EXIT);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test('expands a leading ~ like rsync/scp', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-src-home-'));
    try {
      await fs.mkdir(path.join(root, 'site'));
      expect(
        runShell(buildRemoteSourceReadableCommand('~/site'), undefined, { HOME: root }).code
      ).toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // root reads everything, so the permission case only means something as a user.
  test.skipIf(process.getuid?.() === 0)(
    'reports an existing but unlistable directory as unreadable',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lbprobe-src-'));
      const locked = path.join(root, 'locked');
      await fs.mkdir(locked);
      await fs.chmod(locked, 0o000);
      try {
        expect(runShell(buildRemoteSourceReadableCommand(locked)).code).toBe(
          REMOTE_SOURCE_UNREADABLE_EXIT
        );
      } finally {
        await fs.chmod(locked, 0o700);
        await fs.rm(root, { recursive: true, force: true });
      }
    }
  );
});

describe('SCP fallback file listing', () => {
  const context = { remotePath: '/home/jan/site/', serverName: 'Webserver', username: 'deploy' };

  test('returns the listed files', () => {
    expect(
      parseScpFallbackFileList(
        { code: 0, stdout: '12 ./a.txt\n0 ./sub/b c.txt\n', stderr: '' },
        context
      )
    ).toEqual([
      { path: 'a.txt', size: 12 },
      { path: 'sub/b c.txt', size: 0 },
    ]);
  });

  test('a name split by a newline fails instead of being copied in part', () => {
    expect(() =>
      parseScpFallbackFileList({ code: 0, stdout: '3 ./a\nb.txt\n', stderr: '' }, context)
    ).toThrow('Unexpected line');
  });

  test('a failed cd/find surfaces the remote error, path and SSH user', () => {
    expect(() =>
      parseScpFallbackFileList(
        {
          code: 2,
          stdout: '',
          stderr: "sh: cd: line 0: can't cd to /home/jan/site/: Permission denied\n",
        },
        context
      )
    ).toThrow(
      "Cannot list source path /home/jan/site/ on Webserver (SSH user deploy): sh: cd: line 0: can't cd to /home/jan/site/: Permission denied"
    );
  });

  test('a failure without output still names the exit status', () => {
    expect(() =>
      parseScpFallbackFileList({ code: 1, stdout: '', stderr: '' }, context)
    ).toThrow('Cannot list source path /home/jan/site/ on Webserver (SSH user deploy): exit 1');
    expect(() =>
      parseScpFallbackFileList({ code: null, stdout: '', stderr: '' }, context)
    ).toThrow('exit unknown');
  });

  test('a partial listing with a find error fails like rsync would', () => {
    expect(() =>
      parseScpFallbackFileList(
        { code: 1, stdout: './a.txt\n', stderr: "find: './private': Permission denied\n" },
        context
      )
    ).toThrow("find: './private': Permission denied");
  });

  test('an empty successful listing explains what the fallback skips', () => {
    let message = '';
    try {
      parseScpFallbackFileList({ code: 0, stdout: '\n', stderr: '' }, context);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('No regular files found in /home/jan/site/ on Webserver (SSH user deploy)');
    expect(message).toContain('no symlinks or empty folders');
    expect(message).toContain('install rsync on the source server');
    expect(message).not.toContain('No files to copy');
  });

  test('lastRemoteOutputLines keeps the tail of noisy output', () => {
    expect(lastRemoteOutputLines('motd\n\nline1\nline2\nline3\nline4\n', 2)).toBe(
      'line3 | line4'
    );
    expect(lastRemoteOutputLines(null)).toBe('');
  });
});
