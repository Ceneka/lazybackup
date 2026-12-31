import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  assertLocalDockerAvailable,
  assertValidDockerVolumeName,
  buildDockerVolumeRestoreScript,
  buildPackDockerVolumeCommand,
  buildRestoreDockerVolumeCommand,
  buildTarExcludeArgs,
  checkLocalDockerAvailable,
  DockerUnavailableError,
  isDockerCliMissing,
  isValidDockerVolumeName,
  listLocalDockerVolumes,
  localDockerFailureMessage,
} from './volumes';

describe('isValidDockerVolumeName', () => {
  test('accepts typical volume names', () => {
    expect(isValidDockerVolumeName('data')).toBe(true);
    expect(isValidDockerVolumeName('my_app.data-1')).toBe(true);
    expect(isValidDockerVolumeName('A')).toBe(true);
  });

  test('rejects empty, paths, and injection-like names', () => {
    expect(isValidDockerVolumeName('')).toBe(false);
    expect(isValidDockerVolumeName('-bad')).toBe(false);
    expect(isValidDockerVolumeName('vol/name')).toBe(false);
    expect(isValidDockerVolumeName("vol';rm -rf /")).toBe(false);
    expect(isValidDockerVolumeName('vol name')).toBe(false);
  });
});

describe('assertValidDockerVolumeName', () => {
  test('throws on invalid names', () => {
    expect(() => assertValidDockerVolumeName('../etc')).toThrow(/Invalid Docker volume name/);
  });
});

describe('buildTarExcludeArgs', () => {
  test('quotes patterns for the shell', () => {
    const args = buildTarExcludeArgs(['*.log', "foo'bar"]);
    expect(args).toContain("--exclude='*/*.log'");
    expect(args).toContain(`--exclude='*/foo'\\''bar'`);
  });
});

describe('buildPackDockerVolumeCommand', () => {
  test('streams tar to stdout with a read-only docker mount', () => {
    const cmd = buildPackDockerVolumeCommand('myvol', ['lost+found']);
    expect(cmd).toContain('docker volume inspect \'myvol\' >/dev/null');
    expect(cmd).toContain('docker run --rm');
    // --mount + volume-nocopy: `-v` would auto-create a missing volume (empty backup).
    expect(cmd).toContain(
      `--mount 'type=volume,source=myvol,target=/data,readonly,volume-nocopy'`
    );
    expect(cmd).toContain('alpine');
    // stdout tar: no archive or temp directory is written on the source.
    expect(cmd).toContain('tar czf -');
    expect(cmd).not.toContain('/to');
    expect(cmd).not.toContain('mktemp');
    expect(cmd).toContain(`--exclude='*/lost+found'`);
    expect(cmd).toContain('-C /data .');
  });

  test('rejects invalid volume names before building', () => {
    expect(() => buildPackDockerVolumeCommand('bad;name')).toThrow();
  });
});

describe('buildRestoreDockerVolumeCommand', () => {
  test('builds create+extract-from-stdin command with quoted volume', () => {
    const cmd = buildRestoreDockerVolumeCommand('myvol');
    expect(cmd).toContain('docker volume create');
    expect(cmd).toContain("'myvol'");
    expect(cmd).toContain('docker run --rm -i');
    expect(cmd).toContain('type=volume,source=myvol,target=/data');
    expect(cmd).toContain('tar xzf -');
    expect(cmd).toContain('-C /data');
    expect(cmd).toContain('sh -c');
    // Nothing is copied to the remote host first.
    expect(cmd).not.toContain('/from');
    expect(cmd).not.toContain('mktemp');
  });

  test('alpine restore script is valid POSIX shell', () => {
    const script = buildDockerVolumeRestoreScript();
    expect(() =>
      execFileSync('sh', ['-n', '-c', script], { stdio: 'pipe' })
    ).not.toThrow();
  });
});

describe('buildDockerVolumeRestoreScript behaviour (fake tar)', () => {
  async function runRestoreScript(input: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-tar-stream-'));
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const marker = path.join(root, 'extracted.txt');
    const argsFile = path.join(root, 'args.txt');
    await fs.writeFile(
      path.join(bin, 'tar'),
      [
        '#!/bin/sh',
        `echo "$@" > '${argsFile}'`,
        'case "$1" in',
        '  --help) echo "busybox tar" ;;',
        // `xzf -`: copy the tar stream from stdin to the marker.
        `  xzf) cat > '${marker}' ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
      { mode: 0o755 }
    );
    try {
      execFileSync('sh', ['-c', buildDockerVolumeRestoreScript()], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return {
        ok: true,
        marker: await fs.readFile(marker, 'utf8').catch(() => null),
        args: await fs.readFile(argsFile, 'utf8').catch(() => ''),
      };
    } catch (error) {
      const err = error as { stderr?: Buffer; status?: number };
      return {
        ok: false,
        status: err.status,
        stderr: err.stderr?.toString() ?? '',
      };
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  test('extracts the archive stream from stdin into the volume', async () => {
    const result = await runRestoreScript('tar-bytes');
    expect(result).toEqual({
      ok: true,
      marker: 'tar-bytes',
      args: 'xzf - -C /data\n',
    });
  });
});

describe('isDockerCliMissing', () => {
  test('detects shell output for a missing docker binary', () => {
    expect(isDockerCliMissing('/bin/sh: 1: docker: not found')).toBe(true);
    expect(isDockerCliMissing('/bin/sh: docker: not found')).toBe(true);
    expect(isDockerCliMissing('sh: docker: not found')).toBe(true);
    expect(isDockerCliMissing('docker: not found')).toBe(true);
    expect(isDockerCliMissing('docker: command not found')).toBe(true);
    expect(
      isDockerCliMissing('exec: "docker": executable file not found in $PATH')
    ).toBe(true);
  });

  test('does not flag daemon or permission errors', () => {
    expect(
      isDockerCliMissing(
        'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?'
      )
    ).toBe(false);
    expect(
      isDockerCliMissing(
        'permission denied while trying to connect to the Docker daemon socket'
      )
    ).toBe(false);
    expect(isDockerCliMissing('docker info failed')).toBe(false);
  });
});

describe('assertLocalDockerAvailable', () => {
  test('reports a missing Docker CLI with an actionable message', async () => {
    const error = await assertLocalDockerAvailable(async () => ({
      stdout: '',
      stderr: '/bin/sh: 1: docker: not found',
      code: 127,
    })).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DockerUnavailableError);
    expect((error as DockerUnavailableError).code).toBe('docker_cli_missing');
    expect((error as Error).message).toContain(
      'The Docker CLI is not installed in this environment'
    );
    expect((error as Error).message).toContain('add this host as a Server over SSH');
    expect((error as Error).message).not.toContain('official image');
  });

  test('reports an unreachable daemon with the socket mount and SSH options', async () => {
    const detail =
      'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?';
    const error = await assertLocalDockerAvailable(async () => ({
      stdout: '',
      stderr: detail,
      code: 1,
    })).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(DockerUnavailableError);
    expect((error as DockerUnavailableError).code).toBe('docker_unreachable');
    const message = (error as Error).message;
    expect(message).toContain('Docker is not available on this host.');
    expect(message).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    expect(message).toContain('- /var/run/docker.sock:/var/run/docker.sock');
    expect(message).toContain('control of the whole host');
    expect(message).toContain('password');
    expect(message).toContain('add this machine as a Server over SSH');
    expect(message).toContain(detail);
  });

  test('explains a permission-denied socket', async () => {
    const detail =
      'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock';
    const error = await assertLocalDockerAvailable(async () => ({
      stdout: '',
      stderr: detail,
      code: 1,
    })).catch((err: unknown) => err);

    expect((error as DockerUnavailableError).code).toBe('docker_unreachable');
    expect((error as Error).message).toContain('permission denied on the socket');
    expect((error as Error).message).toContain('official image runs as root');
  });

  test('resolves when docker info succeeds', async () => {
    await expect(
      assertLocalDockerAvailable(async () => ({ stdout: '', stderr: '', code: 0 }))
    ).resolves.toBeUndefined();
  });
});

describe('localDockerFailureMessage', () => {
  test('translates socket connection errors only', () => {
    expect(
      localDockerFailureMessage(
        'docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?.'
      )
    ).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    // Wording of Docker 28 and later.
    for (const detail of [
      'failed to connect to the docker API at tcp://dind:2375: lookup dind: no such host',
      'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock',
    ]) {
      expect(localDockerFailureMessage(detail)).toContain('mount the host Docker socket');
    }
    expect(localDockerFailureMessage('/bin/sh: 1: docker: not found')).toContain(
      'The Docker CLI is not installed'
    );
    expect(
      localDockerFailureMessage('Error response from daemon: No such container: app')
    ).toBeNull();
    expect(localDockerFailureMessage('docker exec requires a running container')).toBeNull();
  });
});

const hasLocalDocker = await checkLocalDockerAvailable();

describe.skipIf(!hasLocalDocker)('local docker daemon', () => {
  test('listLocalDockerVolumes returns names', async () => {
    const volumes = await listLocalDockerVolumes();
    expect(Array.isArray(volumes)).toBe(true);
  });
});
