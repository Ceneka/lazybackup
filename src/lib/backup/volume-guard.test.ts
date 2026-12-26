import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import path from 'path';
import { PassThrough } from 'stream';
import type { SshSession } from '@/lib/ssh/session';
import {
  packDockerVolume,
  packDockerVolumeLocal,
  type DockerShellRunner,
} from '@/lib/docker/volumes';
import type { StreamChildProcess, StreamSpawn } from '@/lib/ssh/stream-command';
import { LOG_SECTION, combineBackupLog } from '@/lib/backup/log-format';
import { shouldRunPreBackupCommands, transferLogMethod } from './index';

process.env.NEXT_RUNTIME = 'nodejs';

type ShellResult = { stdout: string; stderr: string; code: number };
type RemoteResult = { stdout: string; stderr: string; code: number };

const NO_SUCH_VOLUME = 'Error response from daemon: No such volume: ghost';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

/** Fake streaming process: emits the given stdout, stderr and exit status. */
function fakeStreamSpawn(options: {
  calls: string[][];
  output?: string;
  code?: number;
  stderr?: string;
}): StreamSpawn {
  return (command, args) => {
    options.calls.push([command, ...args]);
    const child = new FakeChild();
    queueMicrotask(() => {
      if (options.output) child.stdout.write(options.output);
      child.stdout.end();
      if (options.stderr) child.stderr.write(options.stderr);
      child.stderr.end();
      child.emit('close', options.code ?? 0, null);
    });
    return child as unknown as StreamChildProcess;
  };
}

function fakeRemoteSsh(options: { exists: boolean; calls: string[] }): SshSession {
  const execCommand = async (command: string): Promise<RemoteResult> => {
    options.calls.push(command);
    if (command.includes('docker info')) return { stdout: 'ok', stderr: '', code: 0 };
    if (command.includes('docker volume inspect')) {
      return options.exists
        ? { stdout: '[{}]', stderr: '', code: 0 }
        : { stdout: '', stderr: NO_SUCH_VOLUME, code: 1 };
    }
    return { stdout: '', stderr: '', code: 0 };
  };
  return { execCommand } as unknown as SshSession;
}

function fakeLocalShell(options: {
  exists: boolean;
  calls: string[];
}): DockerShellRunner {
  return async (command): Promise<ShellResult> => {
    options.calls.push(command);
    if (command.includes('docker info')) return { stdout: 'ok', stderr: '', code: 0 };
    if (command.includes('docker volume inspect')) {
      return options.exists
        ? { stdout: '[{}]', stderr: '', code: 0 }
        : { stdout: '', stderr: NO_SUCH_VOLUME, code: 1 };
    }
    return { stdout: '', stderr: '', code: 0 };
  };
}

function spawnCommands(calls: string[][]): string[] {
  return calls
    .map((argv) => argv[argv.length - 1] ?? '')
    .filter((command) => command.includes('docker run'));
}

const tmpDirs: string[] = [];

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('docker volume pack guard: local host', () => {
  test('missing volume throws before any docker run', async () => {
    const calls: string[] = [];
    const spawnCalls: string[][] = [];
    const runShell = fakeLocalShell({ exists: false, calls });
    const spawnImpl = fakeStreamSpawn({ calls: spawnCalls });

    await expect(
      packDockerVolumeLocal('ghost', [], runShell, { spawnImpl })
    ).rejects.toThrow(
      'Docker volume "ghost" was not found on this host. Backups are not created for missing volumes.'
    );

    expect(calls.some((command) => command.includes('docker volume inspect'))).toBe(true);
    // `docker run -v/--mount` would auto-create the volume and pack an empty dir.
    expect(spawnCalls).toEqual([]);
  });

  test('existing volume streams tar stdout with a non-creating --mount', async () => {
    const calls: string[] = [];
    const spawnCalls: string[][] = [];
    const runShell = fakeLocalShell({ exists: true, calls });
    const spawnImpl = fakeStreamSpawn({ calls: spawnCalls, output: 'tar-bytes' });

    const packed = await packDockerVolumeLocal('vol', [], runShell, { spawnImpl });
    if (packed.localTmpDir) tmpDirs.push(packed.localTmpDir);

    expect(packed.localArchivePath.endsWith('vol.tar.gz')).toBe(true);
    expect(packed.bytes).toBe('tar-bytes'.length);
    expect(await fs.readFile(packed.localArchivePath, 'utf8')).toBe('tar-bytes');
    const packs = spawnCommands(spawnCalls);
    expect(packs).toHaveLength(1);
    expect(packs[0]).toContain(
      "--mount 'type=volume,source=vol,target=/data,readonly,volume-nocopy'"
    );
    expect(packs[0]).toContain("docker volume inspect 'vol' >/dev/null &&");
    expect(packs[0]).toContain('tar czf -');
    expect(packs[0]).toContain('-C /data .');
    // No bind-mounted temp dir and no remote/local temp archive on the source.
    expect(packs[0]).not.toContain('/to');
    expect(packs[0]).not.toContain('mktemp');
  });
});

describe('docker volume pack guard: source server', () => {
  test('missing volume throws before any docker run', async () => {
    const calls: string[] = [];
    const spawnCalls: string[][] = [];
    const ssh = fakeRemoteSsh({ exists: false, calls });

    await expect(
      packDockerVolume({
        ssh,
        volumeName: 'ghost',
        outputPath: '/tmp/lazybackup-docker-test-ghost/ghost.tar.gz',
        target: {
          username: 'u',
          host: 'src-1',
          port: 22,
          identityKeyPath: '/tmp/fake-key',
        },
        hostLabel: 'src-1',
        spawnImpl: fakeStreamSpawn({ calls: spawnCalls }),
      })
    ).rejects.toThrow(
      'Docker volume "ghost" was not found on src-1. Backups are not created for missing volumes.'
    );

    expect(spawnCalls).toEqual([]);
    expect(calls.some((command) => command.includes('mktemp'))).toBe(false);
  });

  test('existing volume streams over ssh without a remote temp dir', async () => {
    const calls: string[] = [];
    const spawnCalls: string[][] = [];
    const ssh = fakeRemoteSsh({ exists: true, calls });
    const tmpDir = await fs.mkdtemp('/tmp/lazybackup-docker-test-');
    tmpDirs.push(tmpDir);
    const outputPath = `${tmpDir}/vol.tar.gz`;

    const packed = await packDockerVolume({
      ssh,
      volumeName: 'vol',
      outputPath,
      target: {
        username: 'u',
        host: 'src-1',
        port: 22,
        identityKeyPath: '/tmp/fake-key',
      },
      hostLabel: 'src-1',
      spawnImpl: fakeStreamSpawn({ calls: spawnCalls, output: 'remote-tar' }),
    });

    expect(packed.localArchivePath).toBe(outputPath);
    expect(packed.bytes).toBe('remote-tar'.length);
    expect(await fs.readFile(outputPath, 'utf8')).toBe('remote-tar');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0][0]).toBe('ssh');
    const remoteCommand = spawnCalls[0][spawnCalls[0].length - 1];
    expect(remoteCommand).toContain('tar czf -');
    expect(remoteCommand).toContain('readonly');
    expect(remoteCommand).not.toContain('mktemp');
    expect(remoteCommand).not.toContain('/to');
    expect(calls.some((command) => command.includes('mktemp'))).toBe(false);
  });
});

describe('volume transfer log header', () => {
  test('volume methods use the Docker section header, not rsync', () => {
    expect(transferLogMethod('docker-file-local')).toBe('docker');
    expect(transferLogMethod('docker-file-local-age')).toBe('docker');
    expect(transferLogMethod('docker-relay')).toBe('docker');
    expect(transferLogMethod('docker-s3')).toBe('docker');

    const log = combineBackupLog(
      '',
      'Volume: data\nArchive: data.tar.gz\nSize: 123 bytes',
      transferLogMethod('docker-file-local')
    );

    expect(log.startsWith(LOG_SECTION.transferDocker)).toBe(true);
    expect(log).not.toContain(LOG_SECTION.transferRsync);
    expect(log).toContain('Volume: data');
    expect(log).toContain('Archive: data.tar.gz');
    expect(log).toContain('Size: 123 bytes');
  });

  test('database methods use the Database section header, not rsync', () => {
    expect(transferLogMethod('database-file-local')).toBe('database');
    expect(transferLogMethod('database-file-local-age')).toBe('database');
    expect(transferLogMethod('database-file-s3')).toBe('database');
    expect(transferLogMethod('database-file-peer-mailbox-age')).toBe('database');
    expect(transferLogMethod('database-relay')).toBe('database');

    const log = combineBackupLog(
      '',
      'Engine: postgres\nDatabase: app\nPacked size: 123 bytes',
      transferLogMethod('database-file-local')
    );

    expect(log.startsWith(LOG_SECTION.transferDatabase)).toBe(true);
    expect(log).not.toContain(LOG_SECTION.transferRsync);
    expect(log).toContain('Database: app');
  });

  test('path methods keep the rsync section header', () => {
    expect(transferLogMethod('local-rsync')).toBe('local-rsync');
    expect(transferLogMethod('push-rsync')).toBe('push-rsync');

    const log = combineBackupLog(
      '',
      'Number of files: 1',
      transferLogMethod('local-rsync')
    );

    expect(log.startsWith(LOG_SECTION.transferRsync)).toBe(true);
    expect(log).not.toContain(LOG_SECTION.transferDocker);
  });
});

describe('pre-backup command skip matrix', () => {
  test('S3 and Git sources never run pre-backup commands', () => {
    expect(shouldRunPreBackupCommands('s3', 'path')).toBe(false);
    expect(shouldRunPreBackupCommands('git', 'git_repo')).toBe(false);
  });

  test('lazybackup_instance never runs stale pre-backup commands', () => {
    expect(shouldRunPreBackupCommands('local', 'lazybackup_instance')).toBe(false);
  });

  test('path, docker_volume, and database sources still run them', () => {
    for (const sourceKind of ['local', 'server'] as const) {
      expect(shouldRunPreBackupCommands(sourceKind, 'path')).toBe(true);
      expect(shouldRunPreBackupCommands(sourceKind, 'docker_volume')).toBe(true);
      expect(shouldRunPreBackupCommands(sourceKind, 'database')).toBe(true);
    }
  });
});

describe('docker volume pack: direct local destination', () => {
  test('streams straight to the provided output path without a temp dir', async () => {
    const calls: string[] = [];
    const spawnCalls: string[][] = [];
    const runShell = fakeLocalShell({ exists: true, calls });
    const dir = await fs.mkdtemp('/tmp/lazybackup-docker-direct-');
    tmpDirs.push(dir);
    const outputPath = path.join(dir, '.vol.tar.gz.test.partial');

    const packed = await packDockerVolumeLocal('vol', [], runShell, {
      spawnImpl: fakeStreamSpawn({ calls: spawnCalls, output: 'tar-bytes' }),
      outputPath,
    });

    expect(packed.localTmpDir).toBeNull();
    expect(packed.localArchivePath).toBe(outputPath);
    expect(packed.bytes).toBe('tar-bytes'.length);
    expect(await fs.readFile(outputPath, 'utf8')).toBe('tar-bytes');
  });

  test('removes the partial output when the pack fails', async () => {
    const calls: string[] = [];
    const runShell = fakeLocalShell({ exists: true, calls });
    const dir = await fs.mkdtemp('/tmp/lazybackup-docker-direct-');
    tmpDirs.push(dir);
    const outputPath = path.join(dir, '.vol.tar.gz.test.partial');

    await expect(
      packDockerVolumeLocal('vol', [], runShell, {
        spawnImpl: fakeStreamSpawn({
          calls: [],
          output: 'partial',
          code: 1,
          stderr: 'tar: short write',
        }),
        outputPath,
      })
    ).rejects.toThrow(/short write/);

    expect(await fs.readdir(dir)).toEqual([]);
  });
});

describe('docker volume pack: live volume (TAR-12)', () => {
  const pack = async (stderr: string, code = 1) => {
    const dir = await fs.mkdtemp('/tmp/lazybackup-docker-direct-');
    tmpDirs.push(dir);
    return packDockerVolumeLocal('vol', [], fakeLocalShell({ exists: true, calls: [] }), {
      spawnImpl: fakeStreamSpawn({ calls: [], output: 'tar-bytes', code, stderr }),
      outputPath: path.join(dir, 'vol.partial'),
    });
  };
  const DELAYED = 'tar: error exit delayed from previous errors\n';

  test('vanished files are capped warnings', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `tar: ./s${i}: No such file or directory\n`);
    const packed = await pack(
      `Unable to find image 'alpine:latest' locally\n${lines.join('')}${DELAYED}`
    );
    expect(packed.stderr.split('\n')).toHaveLength(21);
    expect(packed.stderr).toContain('./s0: No such file or directory (vanished; skipped)');
    expect(packed.stderr).toContain('… and 30 more warnings');
  });

  test('every other error still fails the pack', async () => {
    const gone = 'tar: ./s: No such file or directory\n';
    for (const stderr of [
      `${gone}tar: ./b: short read\n${DELAYED}`,
      `${gone}tar: can't open './b': Permission denied\n${DELAYED}`,
      'docker: Error response from daemon: No such file or directory\n',
      '',
    ]) {
      await expect(pack(stderr)).rejects.toThrow(/exited with code 1/);
    }
    await expect(pack(gone, 125)).rejects.toThrow(/exited with code 125/);
  });
});
