import { describe, expect, test } from 'bun:test';
import type { SshSession } from '@/lib/ssh/session';
import type { S2sTransferDeps, ServerToServerTransferResult } from './index';

process.env.NEXT_RUNTIME = 'nodejs';

// The module imports @/lib/db at load time (client creation only); these tests
// never touch the DB or a real SSH connection.
const { transferServerToServer } = await import(`./index.ts?real=${Date.now()}`);

type Calls = {
  probe: number;
  generate: number;
  install: number;
  remove: number;
  upload: number;
  cleanupCredentials: number;
  handshake: number;
  direct: number;
  pull: number;
  push: number;
  cleanupKey: number;
};

type FakeSsh = SshSession & { disposed: boolean };

function makeSsh(): SshSession {
  const ssh = {
    disposed: false,
    execCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    putFile: async () => undefined,
    dispose: () => {
      ssh.disposed = true;
    },
  };
  return ssh as unknown as SshSession;
}

/** Like the OpenSSH session: a disposed connection throws "Not connected to server". */
async function assertConnected(ssh: SshSession): Promise<void> {
  // Yield first so a `finally` that disposes too early has already run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if ((ssh as FakeSsh).disposed) throw new Error('Not connected to server');
}

function makeDeps(overrides: Partial<S2sTransferDeps> = {}) {
  const calls: Calls = {
    probe: 0,
    generate: 0,
    install: 0,
    remove: 0,
    upload: 0,
    cleanupCredentials: 0,
    handshake: 0,
    direct: 0,
    pull: 0,
    push: 0,
    cleanupKey: 0,
  };

  const deps: S2sTransferDeps = {
    connectToServer: (async () => makeSsh()) as S2sTransferDeps['connectToServer'],
    generateKeyPair: (async () => {
      calls.generate += 1;
      return {
        marker: 'lazybackup-ephemeral:test',
        privateKeyPath: '/tmp/eph-key',
        publicKey: 'ssh-ed25519 AAAATest test',
        cleanup: async () => {
          calls.cleanupKey += 1;
        },
      };
    }) as S2sTransferDeps['generateKeyPair'],
    installKey: (async () => {
      calls.install += 1;
    }) as S2sTransferDeps['installKey'],
    removeKey: (async () => {
      calls.remove += 1;
    }) as S2sTransferDeps['removeKey'],
    probeReachable: (async () => {
      calls.probe += 1;
      return { ok: true, detail: 'reachable' };
    }) as S2sTransferDeps['probeReachable'],
    uploadCredentials: (async () => {
      calls.upload += 1;
      return { keyPath: '/tmp/eph-remote-key', knownHostsPath: '/tmp/eph-remote-kh' };
    }) as S2sTransferDeps['uploadCredentials'],
    cleanupCredentials: (async () => {
      calls.cleanupCredentials += 1;
    }) as S2sTransferDeps['cleanupCredentials'],
    handshake: (async () => {
      calls.handshake += 1;
      return { ok: true, detail: '/usr/bin/rsync' };
    }) as S2sTransferDeps['handshake'],
    directRsync: (async () => {
      calls.direct += 1;
      return { stdout: 'sent 1 file', stderr: '' };
    }) as S2sTransferDeps['directRsync'],
    ensureDir: (async () => {}) as S2sTransferDeps['ensureDir'],
    resolveKey: (async () => 'PRIVATE KEY') as S2sTransferDeps['resolveKey'],
    writeIdentity: (async () => ({
      path: '/tmp/identity',
      cleanup: async () => {},
    })) as S2sTransferDeps['writeIdentity'],
    pullPath: (async ({ ssh }: { ssh: SshSession }) => {
      await assertConnected(ssh);
      calls.pull += 1;
      return { stdout: 'pull ok', stderr: '' };
    }) as S2sTransferDeps['pullPath'],
    pushPath: (async ({ ssh }: { ssh: SshSession }) => {
      await assertConnected(ssh);
      calls.push += 1;
      return { stdout: 'push ok', stderr: '', method: 'rsync' };
    }) as S2sTransferDeps['pushPath'],
  };

  return { deps: { ...deps, ...overrides } as S2sTransferDeps, calls };
}

function transferOptions() {
  const sourceServer = {
    id: 'srv-src',
    name: 'source',
    host: '10.0.0.1',
    port: 22,
    username: 'backup',
    password: null,
    privateKey: null,
    sshKeyId: null,
    systemKeyPath: null,
  };
  const destServer = {
    id: 'srv-dst',
    name: 'dest',
    host: '10.0.0.2',
    port: 2222,
    username: 'backup',
    password: null,
    privateKey: null,
    sshKeyId: null,
    systemKeyPath: null,
  };
  return {
    sourceServer,
    destServer,
    sourcePath: '/srv/data',
    destPath: '/srv/backups/data',
    excludePatterns: [],
  } as unknown as Parameters<typeof transferServerToServer>[0];
}

function summaryCount(result: ServerToServerTransferResult, line: string): number {
  return result.stdout.split('\n').filter((entry) => entry === line).length;
}

describe('transferServerToServer mode decisions', () => {
  test('probe fails → relay without generating or installing an ephemeral key', async () => {
    let probeCalls = 0;
    const { deps, calls } = makeDeps({
      probeReachable: (async () => {
        probeCalls += 1;
        return { ok: false, detail: 'Connection refused' };
      }) as unknown as S2sTransferDeps['probeReachable'],
    });

    const result = await transferServerToServer(transferOptions(), deps);

    expect(probeCalls).toBe(1);
    expect(calls.generate).toBe(0);
    expect(calls.install).toBe(0);
    expect(calls.upload).toBe(0);
    expect(calls.handshake).toBe(0);
    expect(calls.direct).toBe(0);
    expect(calls.pull).toBe(1);
    expect(calls.push).toBe(1);
    expect(result.mode).toBe('relay');
    expect(result.reason).toBe(
      'source cannot reach 10.0.0.2:2222 (TCP probe failed)'
    );
    const summary = 'Transfer mode: relay (source cannot reach 10.0.0.2:2222 (TCP probe failed))';
    expect(summaryCount(result, summary)).toBe(2);
    expect(result.stdout).toContain('Probe: Connection refused');
  });

  test('ephemeral key setup failure → relay with the setup reason', async () => {
    const { deps, calls } = makeDeps({
      installKey: (async () => {
        throw new Error('mkdir: cannot create directory /home/backup/.ssh: Permission denied');
      }) as unknown as S2sTransferDeps['installKey'],
    });

    const result = await transferServerToServer(transferOptions(), deps);

    expect(calls.generate).toBe(1);
    expect(calls.upload).toBe(0);
    expect(calls.direct).toBe(0);
    expect(calls.pull).toBe(1);
    expect(calls.push).toBe(1);
    expect(calls.remove).toBe(1);
    expect(result.mode).toBe('relay');
    expect(result.reason?.startsWith('ephemeral key setup failed:')).toBe(true);
    expect(result.reason).toContain('Permission denied');
  });

  test('handshake failure → relay with the key/host-key/rsync reason', async () => {
    const { deps, calls } = makeDeps({
      handshake: (async () => ({
        ok: false,
        detail: 'Host key verification failed.',
      })) as unknown as S2sTransferDeps['handshake'],
    });

    const result = await transferServerToServer(transferOptions(), deps);

    expect(calls.install).toBe(1);
    expect(calls.upload).toBe(1);
    expect(calls.direct).toBe(0);
    expect(calls.pull).toBe(1);
    expect(calls.push).toBe(1);
    expect(result.mode).toBe('relay');
    expect(result.reason).toContain('source could not SSH to the destination');
    expect(result.reason).toContain('Host key verification failed.');
  });

  test('successful direct rsync → mode direct, no relay, square summary', async () => {
    const { deps, calls } = makeDeps();

    const result = await transferServerToServer(transferOptions(), deps);

    expect(calls.probe).toBe(1);
    expect(calls.generate).toBe(1);
    expect(calls.install).toBe(1);
    expect(calls.handshake).toBe(1);
    expect(calls.direct).toBe(1);
    expect(calls.pull).toBe(0);
    expect(calls.push).toBe(0);
    expect(calls.remove).toBe(1);
    expect(calls.cleanupCredentials).toBe(1);
    expect(result.mode).toBe('direct');
    expect(result.reason).toBeUndefined();
    expect(summaryCount(result, 'Transfer mode: direct')).toBe(2);
    expect(result.stdout).toContain('sent 1 file');
  });

  test('direct rsync failure → relay with a direct rsync reason', async () => {
    const { deps, calls } = makeDeps();
    deps.directRsync = (async () => {
      calls.direct += 1;
      throw new Error('rsync: [sender] write error: Broken pipe (32)');
    }) as S2sTransferDeps['directRsync'];

    const result = await transferServerToServer(transferOptions(), deps);

    expect(calls.direct).toBe(1);
    expect(calls.pull).toBe(1);
    expect(calls.push).toBe(1);
    expect(result.mode).toBe('relay');
    expect(result.reason?.startsWith('direct rsync failed:')).toBe(true);
    expect(result.reason).toContain('Broken pipe');
  });

  test('missing rsync on the source is reported as its own reason', async () => {
    const { deps } = makeDeps({
      directRsync: (async () => {
        throw new Error('PATH=... rsync: command not found');
      }) as unknown as S2sTransferDeps['directRsync'],
    });

    const result = await transferServerToServer(transferOptions(), deps);

    expect(result.mode).toBe('relay');
    expect(result.reason).toBe('source has no rsync');
  });
});


describe('transferServerToServer preserveMetadata', () => {
  function sshWithVersion(output: string) {
    return {
      execCommand: async (command: string) =>
        command.includes('rsync --version')
          ? { code: 0, stdout: output, stderr: '' }
          : { code: 0, stdout: '', stderr: '' },
      putFile: async () => undefined,
      dispose: () => {},
    } as unknown as SshSession;
  }
  const goodVersion =
    'rsync  version 3.2.8  protocol version 31\nCapabilities:\n  ACLs, xattrs, hardlinks';
  const badVersion =
    'rsync  version 3.0.9  protocol version 30\nCapabilities:\n  no ACLs, xattrs, hardlinks';

  test('fails before probing when an endpoint rsync lacks ACLs', async () => {
    const { deps, calls } = makeDeps();
    deps.connectToServer = (async () => sshWithVersion(badVersion)) as S2sTransferDeps['connectToServer'];

    await expect(
      transferServerToServer({ ...transferOptions(), preserveMetadata: true }, deps)
    ).rejects.toThrow(/preserveMetadata requires rsync.*does not support ACLs/);
    expect(calls.probe).toBe(0);
    expect(calls.direct).toBe(0);
    expect(calls.pull).toBe(0);
    expect(calls.push).toBe(0);
  });

  test('forwards preserveMetadata to the direct rsync after checking both remotes', async () => {
    const { deps, calls } = makeDeps();
    deps.connectToServer = (async () => sshWithVersion(goodVersion)) as S2sTransferDeps['connectToServer'];
    let directOptions: Record<string, unknown> | null = null;
    deps.directRsync = (async (options: Record<string, unknown>) => {
      calls.direct += 1;
      directOptions = options;
      return { stdout: 'sent', stderr: '' };
    }) as unknown as S2sTransferDeps['directRsync'];

    const result = await transferServerToServer(
      { ...transferOptions(), preserveMetadata: true },
      deps
    );
    expect(result.mode).toBe('direct');
    expect(directOptions?.preserveMetadata).toBe(true);
  });

  test('relaying one file never mirrors deletes into the destination folder', async () => {
    const { deps } = makeDeps({
      probeReachable: (async () => ({ ok: false, detail: 'unreachable' })) as unknown as S2sTransferDeps['probeReachable'],
    });
    const seen: Array<Record<string, unknown>> = [];
    deps.pushPath = (async (options: Record<string, unknown>) => {
      seen.push(options);
      return { stdout: '', stderr: '', method: 'rsync' };
    }) as unknown as S2sTransferDeps['pushPath'];
    const mirror = { deleteExtraneous: true, protectFilters: ['P /x'] };
    await transferServerToServer({ ...transferOptions(), ...mirror, sourceIsFile: true }, deps);
    await transferServerToServer({ ...transferOptions(), ...mirror }, deps);
    expect(seen.map((options) => [options.deleteExtraneous, options.protectFilters])).toEqual([
      [false, []],
      [true, ['P /x']],
    ]);
  });

  test('forwards preserveMetadata to both relay legs', async () => {
    const { deps, calls } = makeDeps({
      probeReachable: (async () => ({ ok: false, detail: 'unreachable' })) as unknown as S2sTransferDeps['probeReachable'],
    });
    deps.connectToServer = (async () => sshWithVersion(goodVersion)) as S2sTransferDeps['connectToServer'];
    const seen: Array<Record<string, unknown>> = [];
    deps.pullPath = (async (options: Record<string, unknown>) => {
      calls.pull += 1;
      seen.push(options);
      return { stdout: '', stderr: '', method: 'rsync' };
    }) as unknown as S2sTransferDeps['pullPath'];
    deps.pushPath = (async (options: Record<string, unknown>) => {
      calls.push += 1;
      seen.push(options);
      return { stdout: '', stderr: '', method: 'rsync' };
    }) as unknown as S2sTransferDeps['pushPath'];

    const result = await transferServerToServer(
      { ...transferOptions(), preserveMetadata: true },
      deps
    );
    expect(result.mode).toBe('relay');
    expect(seen).toHaveLength(2);
    expect(seen.every((options) => options.preserveMetadata === true)).toBe(true);
  });
});
