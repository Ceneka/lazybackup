import { describe, expect, test } from 'bun:test';
import { detectRestrictedShell } from './restricted-shell';
import { getBackupTransportCapabilities } from './index';
import type { SshCommandResult, SshExecOptions } from './session';

const MARKER = 'LB_SHELL_42';

function result(
  stdout = '',
  stderr = '',
  code: number | null = 0
): SshCommandResult {
  return { code, signal: null, stdout, stderr };
}

function isPosixProbe(command: string) {
  return command.includes('$((40+2))') && command.includes('| cat');
}
function isFishProbe(command: string) {
  return command.includes('(math 40 + 2)');
}
function isCshProbe(command: string) {
  return command.includes('@ _lbprobe = 40 + 2');
}

/** Simulate a login shell for the three shell-only probes. */
function shellSession(
  kind: 'sh' | 'busybox' | 'banner' | 'fish' | 'csh',
  calls: string[] = []
) {
  return {
    async execCommand(command: string): Promise<SshCommandResult> {
      calls.push(command);
      if (isPosixProbe(command)) {
        if (kind === 'sh' || kind === 'busybox') return result(`${MARKER}\n`);
        if (kind === 'banner') {
          return result(`Welcome to the server!\nLast login: yesterday\n${MARKER}\r\n`);
        }
        return result('', 'syntax error', 2);
      }
      if (isFishProbe(command)) {
        if (kind === 'fish') return result(`${MARKER}\n`);
        return result('', 'syntax error', 1);
      }
      if (isCshProbe(command)) {
        if (kind === 'csh') return result(`${MARKER}\n`);
        return result('', 'command not found', 127);
      }
      return result();
    },
  };
}

/** Simulate Storage Box / rsync.net: only fixed commands, no shell syntax. */
function restrictedSession(calls: string[] = []) {
  return {
    async execCommand(command: string): Promise<SshCommandResult> {
      calls.push(command);
      return result('', `Command not found: ${command}`, 127);
    },
  };
}

describe('detectRestrictedShell', () => {
  test('recognises POSIX sh, BusyBox sh and a noisy login banner/profile', async () => {
    for (const kind of ['sh', 'busybox', 'banner'] as const) {
      expect(await detectRestrictedShell(shellSession(kind))).toBe('shell');
    }
  });

  test('recognises fish and csh login shells (not restricted)', async () => {
    expect(await detectRestrictedShell(shellSession('fish'))).toBe('shell');
    expect(await detectRestrictedShell(shellSession('csh'))).toBe('shell');
  });

  test('reports restricted when shell probes are rejected', async () => {
    const calls: string[] = [];
    expect(await detectRestrictedShell(restrictedSession(calls))).toBe('restricted');
    expect(calls).toHaveLength(3);
    // The expected marker never appears literally in a probe command.
    for (const call of calls) expect(call).not.toContain(MARKER);
  });

  test('never reports a dropped connection or auth failure as restricted', async () => {
    const closed = {
      async execCommand(): Promise<SshCommandResult> {
        return result('', 'Connection to host closed.', 255);
      },
    };
    expect(await detectRestrictedShell(closed)).toBe('unknown');

    const auth = {
      async execCommand(): Promise<SshCommandResult> {
        return result('', 'Permission denied (publickey).', 255);
      },
    };
    expect(await detectRestrictedShell(auth)).toBe('unknown');

    const thrown = {
      async execCommand(): Promise<SshCommandResult> {
        throw new Error('SSH command failed: connection reset');
      },
    };
    expect(await detectRestrictedShell(thrown)).toBe('unknown');
  });

  test('keeps today\'s behaviour when commands silently produce no output', async () => {
    const silent = {
      async execCommand(): Promise<SshCommandResult> {
        return result('', '', 0);
      },
    };
    expect(await detectRestrictedShell(silent)).toBe('unknown');
  });

  test('never reports a timeout as restricted', async () => {
    const hanging = {
      execCommand(_command: string, options?: SshExecOptions): Promise<SshCommandResult> {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        });
      },
    };
    expect(await detectRestrictedShell(hanging, { timeoutMs: 10 })).toBe('unknown');
  });
});

describe('getBackupTransportCapabilities', () => {
  test('healthy rsync server skips the restricted-shell probe', async () => {
    const calls: string[] = [];
    const ssh = {
      async execCommand(command: string): Promise<SshCommandResult> {
        calls.push(command);
        if (command.includes('command -v rsync')) return result('/usr/bin/rsync\n');
        return result('', 'unexpected probe', 1);
      },
    };
    const caps = await getBackupTransportCapabilities(ssh as never);
    expect(caps).toMatchObject({ rsyncAvailable: true, restrictedShell: false });
    expect(calls).toHaveLength(1);
  });

  test('server without rsync on a real shell is not restricted', async () => {
    const calls: string[] = [];
    const shell = shellSession('sh', calls);
    const ssh = {
      async execCommand(command: string): Promise<SshCommandResult> {
        if (command.includes('command -v rsync')) {
          calls.push(command);
          return result('', '', 1);
        }
        if (command.includes('[ -x /usr/bin/rsync ]')) {
          calls.push(command);
          return result('', '', 1);
        }
        return shell.execCommand(command);
      },
    };
    const caps = await getBackupTransportCapabilities(ssh as never);
    expect(caps).toMatchObject({ rsyncAvailable: false, restrictedShell: false });
    expect(calls).toHaveLength(3);
  });

  test('server without rsync and without a shell is flagged restricted', async () => {
    const calls: string[] = [];
    const restricted = restrictedSession(calls);
    const ssh = {
      async execCommand(command: string): Promise<SshCommandResult> {
        if (command.includes('command -v rsync')) {
          calls.push(command);
          return result('', 'Command not found', 127);
        }
        if (command.includes('[ -x /usr/bin/rsync ]')) {
          calls.push(command);
          return result('', 'Command not found', 127);
        }
        return restricted.execCommand(command);
      },
    };
    const caps = await getBackupTransportCapabilities(ssh as never);
    expect(caps).toMatchObject({ rsyncAvailable: false, restrictedShell: true });
  });

  test('caches the result per session', async () => {
    const calls: string[] = [];
    const ssh = {
      async execCommand(command: string): Promise<SshCommandResult> {
        calls.push(command);
        if (command.includes('command -v rsync')) return result('/usr/bin/rsync\n');
        return result();
      },
    };
    await getBackupTransportCapabilities(ssh as never);
    await getBackupTransportCapabilities(ssh as never);
    expect(calls).toHaveLength(1);
  });
});
