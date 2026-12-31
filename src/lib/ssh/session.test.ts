import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import {
  openSshSession,
  type SshChildProcess,
  type SshSpawn,
  type SshSpawnOptions,
} from './session';

type SpawnCall = {
  command: string;
  args: string[];
  options: SshSpawnOptions;
  stdin: Buffer[];
};

type FakeResult = {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  /** Finish on stdin EOF instead of on the next tick (putFile). */
  afterStdin?: boolean;
};

class FakeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  private finished = false;

  constructor(private readonly result: FakeResult) {
    super();
  }

  kill(): boolean {
    this.finish(null, 'SIGTERM');
    return true;
  }

  finish(
    code: number | null = this.result.code ?? 0,
    signal: NodeJS.Signals | null = this.result.signal ?? null
  ): void {
    if (this.finished) return;
    this.finished = true;
    this.stdout.end(this.result.stdout ?? '');
    this.stderr.end(this.result.stderr ?? '');
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

function fakeSpawn(
  handler: (call: SpawnCall) => FakeResult
): { spawnImpl: SshSpawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawnImpl: SshSpawn = (command, args, options) => {
    const call: SpawnCall = { command, args: [...args], options, stdin: [] };
    calls.push(call);
    const result = handler(call);
    const child = new FakeProcess(result);
    const proc = child as unknown as SshChildProcess & FakeProcess;
    // Attach before the caller starts writing: stdin is piped only for putFile.
    child.stdin.on('data', (chunk: Buffer) => call.stdin.push(chunk));
    if (result.afterStdin) {
      // stdin is piped for putFile; finish once the file has been consumed.
      void (async () => {
        await new Promise<void>((resolve) => child.stdin.once('end', resolve));
        child.finish();
      })();
    } else {
      setTimeout(() => child.finish(), 0);
    }
    return proc;
  };
  return { spawnImpl, calls };
}

function isMaster(call: SpawnCall): boolean {
  return call.args.includes('-M');
}

function isClose(call: SpawnCall): boolean {
  return call.args.includes('-O') && call.args.includes('exit');
}

function controlPathOf(call: SpawnCall): string {
  const option = call.args.find((arg) => arg.startsWith('ControlPath='));
  if (!option) throw new Error('no ControlPath in argv');
  return option.slice('ControlPath='.length);
}

function keyServer(overrides: Record<string, unknown> = {}) {
  return {
    name: 'srv',
    host: 'example.com',
    port: 2222,
    username: 'root',
    authType: 'key' as const,
    password: null,
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n',
    sshKeyId: null,
    systemKeyPath: null,
    ...overrides,
  };
}

function passwordServer(overrides: Record<string, unknown> = {}) {
  return keyServer({
    authType: 'password' as const,
    privateKey: null,
    password: 'hunter2-secret',
    ...overrides,
  });
}

const defaultHandler = (call: SpawnCall): FakeResult => {
  if (isMaster(call) || isClose(call)) return { code: 0 };
  return { code: 0, stdout: ' hi \n' };
};

let root: string;
let previousKnownHosts: string | undefined;
let previousKeysPath: string | undefined;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'lazybackup-session-'));
  previousKnownHosts = process.env.LAZYBACKUP_KNOWN_HOSTS;
  previousKeysPath = process.env.SSH_KEYS_PATH;
  process.env.LAZYBACKUP_KNOWN_HOSTS = path.join(root, 'ssh_known_hosts');
  process.env.SSH_KEYS_PATH = path.join(root, 'keys');
});

afterEach(() => {
  if (previousKnownHosts === undefined) delete process.env.LAZYBACKUP_KNOWN_HOSTS;
  else process.env.LAZYBACKUP_KNOWN_HOSTS = previousKnownHosts;
  if (previousKeysPath === undefined) delete process.env.SSH_KEYS_PATH;
  else process.env.SSH_KEYS_PATH = previousKeysPath;
  rmSync(root, { recursive: true, force: true });
});

/**
 * Real identity files under this test's root. Injected so a `mock.module` of
 * `@/lib/ssh` leaked from another file (Alpine runs without --isolate) cannot
 * replace the helpers that re-export from ./identity.
 */
function identitySeams() {
  let counter = 0;
  return {
    resolvePrivateKey: async () => 'TEST PRIVATE KEY\n',
    writeIdentityFile: async (content: string) => {
      const dir = path.join(root, 'keys');
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const keyPath = path.join(dir, `id-test-${counter++}`);
      await fs.writeFile(keyPath, content, { mode: 0o600 });
      return { path: keyPath, cleanup: async () => { await fs.unlink(keyPath).catch(() => {}); } };
    },
  };
}

describe('openSshSession (key auth)', () => {
  test('opens one master and runs commands over its ControlPath', async () => {
    const { spawnImpl, calls } = fakeSpawn(defaultHandler);
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });

    expect(calls).toHaveLength(1);
    const master = calls[0]!;
    expect(master.command).toBe('ssh');
    expect(master.args).toContain('-M');
    expect(master.args).toContain('-N');
    expect(master.args).toContain('-f');
    expect(master.args).toContain('BatchMode=yes');
    expect(master.args).toContain('IdentitiesOnly=yes');
    expect(master.args.join(' ')).toContain('ControlMaster=yes');
    expect(master.args.join(' ')).toContain('ControlPersist=600');
    expect(master.args).toContain('root@example.com');
    expect(master.args[master.args.indexOf('-p') + 1]).toBe('2222');
    expect(master.args).toContain('UserKnownHostsFile=' + process.env.LAZYBACKUP_KNOWN_HOSTS);
    // No password path for a key server.
    expect(master.options.env).toBeUndefined();
    expect(master.options.stdio[0]).toBe('ignore');
    const identityPath = master.args[master.args.indexOf('-i') + 1]!;
    expect(identityPath.startsWith(path.join(root, 'keys', 'id-test-'))).toBe(true);

    const result = await session.execCommand('echo hi');
    expect(result).toEqual({
      code: 0,
      signal: null,
      stdout: 'hi',
      stderr: '',
    });

    const exec = calls[1]!;
    expect(exec.args).toContain('ControlMaster=no');
    expect(controlPathOf(exec)).toBe(controlPathOf(master));
    expect(exec.args).toContain('--');
    expect(exec.args[exec.args.length - 2]).toBe('root@example.com');
    expect(exec.args[exec.args.length - 1]).toBe('echo hi');

    await session.disposeAsync();
    await expect(fs.access(identityPath)).rejects.toThrow();
  });

  test('returns non-zero exits instead of throwing', async () => {
    const { spawnImpl } = fakeSpawn((call) => {
      if (isMaster(call)) return { code: 0 };
      return { code: 3, stdout: 'out', stderr: 'boom' };
    });
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    await expect(session.execCommand('false')).resolves.toMatchObject({
      code: 3,
      stdout: 'out',
      stderr: 'boom',
    });
    await session.disposeAsync();
  });

  test('throws "Not connected to server" after dispose', async () => {
    const { spawnImpl } = fakeSpawn(defaultHandler);
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    await session.disposeAsync();
    await expect(session.execCommand('echo hi')).rejects.toThrow(
      'Not connected to server'
    );
  });

  test('downloadFile streams cat output to a 0600 file and removes it on failure', async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => {
      if (isMaster(call)) return { code: 0 };
      return { code: 0, stdout: 'archive-bytes' };
    });
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    const dest = path.join(root, 'lazybackup-instance-a.tar.gz');
    const progress: number[] = [];
    const result = await session.downloadFile('/srv/backups/lazybackup-instance-a.tar.gz', dest, {
      onProgress: (bytes) => progress.push(bytes),
    });
    expect(result.size).toBe(13);
    expect(readFileSync(dest, 'utf8')).toBe('archive-bytes');
    expect((await fs.stat(dest)).mode & 0o777).toBe(0o600);
    expect(progress.at(-1)).toBe(13);
    const cat = calls[1]!;
    expect(cat.args.join(' ')).toContain("cat -- '/srv/backups/lazybackup-instance-a.tar.gz'");
    await session.disposeAsync();

    const failing = fakeSpawn((call) => {
      if (isMaster(call)) return { code: 0 };
      return { code: 1, stderr: 'No such file' };
    });
    const broken = await openSshSession(keyServer(), {
      spawnImpl: failing.spawnImpl,
      ...identitySeams(),
    });
    const missing = path.join(root, 'missing.tar.gz');
    await expect(broken.downloadFile('/srv/missing', missing)).rejects.toThrow('No such file');
    await expect(fs.access(missing)).rejects.toThrow();
    await broken.disposeAsync();
  });
});

describe('openSshSession (password auth)', () => {
  test('uses SSH_ASKPASS and never puts the password in argv or env', async () => {
    const { spawnImpl, calls } = fakeSpawn(defaultHandler);
    const session = await openSshSession(passwordServer(), { spawnImpl, ...identitySeams() });

    const master = calls[0]!;
    expect(master.args.join(' ')).not.toContain('hunter2-secret');
    expect(Object.values(master.options.env ?? {}).join(' ')).not.toContain(
      'hunter2-secret'
    );
    expect(master.args).toContain('BatchMode=no');
    expect(master.args.join(' ')).toContain(
      'PreferredAuthentications=password,keyboard-interactive'
    );
    expect(master.args).toContain('PubkeyAuthentication=no');
    expect(master.args).toContain('NumberOfPasswordPrompts=1');
    expect(master.args).not.toContain('-i');
    expect(master.options.stdio[0]).toBe('ignore');

    const env = master.options.env!;
    expect(env.SSH_ASKPASS_REQUIRE).toBe('force');
    const askpass = env.SSH_ASKPASS!;
    const script = readFileSync(askpass, 'utf8');
    expect(script).toContain('LAZYBACKUP_ASKPASS_FILE');
    expect(script).toStartWith('#!/bin/sh');

    const passwordFile = env.LAZYBACKUP_ASKPASS_FILE!;
    expect(readFileSync(passwordFile, 'utf8')).toBe('hunter2-secret');

    const exec = await session.execCommand('whoami');
    expect(exec.stdout).toBe('hi');
    expect(calls[1]!.args).toContain('BatchMode=no');
    expect(calls[1]!.options.env?.SSH_ASKPASS).toBe(askpass);

    await session.disposeAsync();
    await expect(fs.access(passwordFile)).rejects.toThrow();
  });

  test('classifies a wrong password as an authentication failure', async () => {
    const { spawnImpl, calls } = fakeSpawn(() => ({
      code: 255,
      stderr: 'root@example.com: Permission denied (publickey,password).',
    }));
    await expect(openSshSession(passwordServer(), { spawnImpl, ...identitySeams() })).rejects.toThrow(
      'SSH authentication failed for root@example.com:2222'
    );

    const master = calls[0]!;
    const passwordFile = master.options.env?.LAZYBACKUP_ASKPASS_FILE;
    expect(passwordFile).toBeDefined();
    await expect(fs.access(passwordFile!)).rejects.toThrow();
  });
});

describe('session error classification', () => {
  async function rejectWith(stderr: string): Promise<Error> {
    const { spawnImpl } = fakeSpawn(() => ({ code: 255, stderr }));
    try {
      await openSshSession(keyServer(), {
        spawnImpl,
        ...identitySeams(),
        // Transient classifications retry; keep the test instant.
        connectRetry: { sleep: async () => {} },
      });
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected openSshSession to fail');
  }

  test('host key mismatch keeps the actionable known_hosts message', async () => {
    const error = await rejectWith(
      '@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n' +
        'Host key verification failed.'
    );
    expect(error.message).toMatch(/host key mismatch/i);
    expect(error.message).toContain('[example.com]:2222');
    expect(error.message).toContain('known_hosts');
  });

  test('connection refused', async () => {
    const error = await rejectWith(
      'ssh: connect to host example.com port 2222: Connection refused'
    );
    expect(error.message).toContain('was refused');
    expect(error.message).toContain('root@example.com:2222');
  });

  test('unknown host', async () => {
    const error = await rejectWith(
      'ssh: Could not resolve hostname example.com: Name or service not known'
    );
    expect(error.message).toContain('Could not resolve SSH host example.com');
  });

  test('awkward askpass execution is explained', async () => {
    const { spawnImpl, calls } = fakeSpawn(() => ({
      code: 255,
      stderr: 'ssh_askpass: exec(/tmp/askpass.sh): Permission denied',
    }));
    try {
      await openSshSession(passwordServer(), { spawnImpl, ...identitySeams() });
      throw new Error('expected openSshSession to fail');
    } catch (error) {
      expect((error as Error).message).toMatch(/executable SSH temp dir/i);
      expect((error as Error).message).toMatch(/askpass\.sh/);
    }
    // The password file and control dir are cleaned up on failure.
    const env = calls[0]!.options.env!;
    await expect(fs.access(env.LAZYBACKUP_ASKPASS_FILE!)).rejects.toThrow();
    await expect(fs.access(path.dirname(controlPathOf(calls[0]!)))).rejects.toThrow();
  });
});

describe('putFile and dispose', () => {
  test('streams the file through cat with umask 077', async () => {
    const { spawnImpl, calls } = fakeSpawn((call) => {
      if (isMaster(call) || isClose(call)) return { code: 0 };
      return { code: 0, afterStdin: true };
    });
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    const local = path.join(root, 'payload');
    await fs.writeFile(local, 'secret-bytes');
    await session.putFile(local, '/remote/~/dir/file.txt');

    const upload = calls[1]!;
    expect(upload.args[upload.args.length - 1]).toBe(
      `umask 077 && cat > '/remote/~/dir/file.txt'`
    );
    expect(Buffer.concat(upload.stdin).toString('utf8')).toBe('secret-bytes');
    await session.disposeAsync();
  });

  test('putFile rejects a non-zero remote exit', async () => {
    const { spawnImpl } = fakeSpawn((call) => {
      if (isMaster(call) || isClose(call)) return { code: 0 };
      return { code: 1, stderr: 'cat: permission denied', afterStdin: true };
    });
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    const local = path.join(root, 'payload');
    await fs.writeFile(local, 'x');
    await expect(session.putFile(local, '/nope')).rejects.toThrow(
      /Failed to upload file to \/nope/
    );
    await session.disposeAsync();
  });

  test('dispose is idempotent, closes the master and removes temp files', async () => {
    const { spawnImpl, calls } = fakeSpawn(defaultHandler);
    const session = await openSshSession(keyServer(), { spawnImpl, ...identitySeams() });
    const master = calls[0]!;
    const controlDir = path.dirname(controlPathOf(master));
    const identityPath = master.args[master.args.indexOf('-i') + 1]!;
    expect(await fs.stat(controlDir)).toBeTruthy();

    session.dispose();
    session.dispose();
    await session.disposeAsync();
    await session.disposeAsync();

    const closeCalls = calls.filter(isClose);
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]!.args).toContain(`ControlPath=${path.join(controlDir, 'sock')}`);
    await expect(fs.access(controlDir)).rejects.toThrow();
    await expect(fs.access(identityPath)).rejects.toThrow();
  });
});

describe('connection retry on transient failures', () => {
  test('retries only the ControlMaster start and logs the retry line', async () => {
    let masterAttempts = 0;
    const retryLines: string[] = [];
    const sleepCalls: number[] = [];
    const { spawnImpl, calls } = fakeSpawn((call) => {
      if (isClose(call)) return { code: 0 };
      if (isMaster(call)) {
        masterAttempts += 1;
        if (masterAttempts === 1) {
          return {
            code: 255,
            stderr: 'ssh: connect to host example.com port 2222: Connection timed out',
          };
        }
        return { code: 0 };
      }
      return { code: 0, stdout: 'ok' };
    });

    const session = await openSshSession(keyServer(), {
      spawnImpl,
      ...identitySeams(),
      onRetry: (message) => retryLines.push(message),
      connectRetry: {
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    });

    expect(masterAttempts).toBe(2);
    expect(sleepCalls).toEqual([2000]);
    expect(retryLines).toEqual([
      'SSH connection to root@example.com:2222 failed (Connection timed out); retrying in 2s (attempt 2/3)',
    ]);

    const masters = calls.filter(isMaster);
    expect(masters).toHaveLength(2);
    const firstControlPath = controlPathOf(masters[0]!);
    const secondControlPath = controlPathOf(masters[1]!);
    expect(secondControlPath).not.toBe(firstControlPath);
    await expect(fs.access(path.dirname(firstControlPath))).rejects.toThrow();
    // The same identity material is reused for the retried attempt.
    expect(masters[1]!.args[masters[1]!.args.indexOf('-i') + 1]).toBe(
      masters[0]!.args[masters[0]!.args.indexOf('-i') + 1]
    );
    // The failed attempt's control dir was closed before the retry.
    expect(calls.find(isClose)?.args).toContain(`ControlPath=${firstControlPath}`);

    await session.disposeAsync();
  });

  test('does not retry authentication failures', async () => {
    let masterAttempts = 0;
    const retryLines: string[] = [];
    const sleepCalls: number[] = [];
    const { spawnImpl, calls } = fakeSpawn((call) => {
      if (isMaster(call)) {
        masterAttempts += 1;
        return {
          code: 255,
          stderr: 'root@example.com: Permission denied (publickey,password).',
        };
      }
      return { code: 0 };
    });

    await expect(
      openSshSession(passwordServer(), {
        spawnImpl,
        ...identitySeams(),
        onRetry: (message) => retryLines.push(message),
        connectRetry: {
          sleep: async (ms) => {
            sleepCalls.push(ms);
          },
        },
      })
    ).rejects.toThrow('SSH authentication failed for root@example.com:2222');

    expect(masterAttempts).toBe(1);
    expect(calls.filter(isMaster)).toHaveLength(1);
    expect(retryLines).toEqual([]);
    expect(sleepCalls).toEqual([]);
  });

  test('preserves the original error after all retries fail', async () => {
    let masterAttempts = 0;
    const retryLines: string[] = [];
    const sleepCalls: number[] = [];
    const { spawnImpl } = fakeSpawn((call) => {
      if (isMaster(call)) {
        masterAttempts += 1;
        return {
          code: 255,
          stderr: 'ssh: connect to host example.com port 2222: Connection refused',
        };
      }
      return { code: 0 };
    });

    let caught: unknown;
    try {
      await openSshSession(keyServer(), {
        spawnImpl,
        ...identitySeams(),
        onRetry: (message) => retryLines.push(message),
        connectRetry: {
          sleep: async (ms) => {
            sleepCalls.push(ms);
          },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      'SSH connection to root@example.com:2222 was refused: ' +
        'ssh: connect to host example.com port 2222: Connection refused'
    );
    expect(masterAttempts).toBe(3);
    expect(sleepCalls).toEqual([2000, 5000]);
    expect(retryLines).toHaveLength(2);
  });

  test('aborts a retry backoff when the run signal aborts', async () => {
    const reason = new Error('Cancelled by user');
    const controller = new AbortController();
    let masterAttempts = 0;
    let sleepEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      sleepEntered = resolve;
    });
    const { spawnImpl } = fakeSpawn((call) => {
      if (isMaster(call)) {
        masterAttempts += 1;
        return {
          code: 255,
          stderr: 'ssh: connect to host example.com port 2222: Connection reset by peer',
        };
      }
      return { code: 0 };
    });

    const pending = openSshSession(keyServer(), {
      spawnImpl,
      ...identitySeams(),
      signal: controller.signal,
      connectRetry: {
        sleep: (_ms, signal) => {
          sleepEntered();
          return new Promise<void>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      },
    });

    await entered;
    controller.abort(reason);
    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(reason);
    expect(masterAttempts).toBe(1);
  });
});
