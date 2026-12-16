import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import {
  streamCommandOutputToFile,
  streamFileToCommandInput,
  streamFileToRemoteCommand,
  streamRemoteCommandToFile,
  type StreamChildProcess,
  type StreamSpawn,
} from './stream-command';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

type Invocation = { command: string; args: readonly string[] };

function fakeDownloadSpawn(result: {
  chunks?: string[];
  code?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
}): { spawnImpl: StreamSpawn; invocations: Invocation[] } {
  const invocations: Invocation[] = [];
  const spawnImpl: StreamSpawn = (command, args) => {
    invocations.push({ command, args: [...args] });
    const child = new FakeChild();
    queueMicrotask(() => {
      for (const chunk of result.chunks ?? []) child.stdout.write(chunk);
      child.stdout.end();
      if (result.stderr) child.stderr.write(result.stderr);
      child.stderr.end();
      child.emit('close', result.code ?? 0, result.signal ?? null);
    });
    return child as unknown as StreamChildProcess;
  };
  return { spawnImpl, invocations };
}

function fakeUploadSpawn(result: {
  code?: number | null;
  signal?: NodeJS.Signals | null;
  stderr?: string;
}): { spawnImpl: StreamSpawn; received: () => string } {
  const chunks: Buffer[] = [];
  const spawnImpl: StreamSpawn = () => {
    const child = new FakeChild();
    child.stdin.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    child.stdin.on('end', () => {
      if (result.stderr) child.stderr.write(result.stderr);
      child.stderr.end();
      child.emit('close', result.code ?? 0, result.signal ?? null);
    });
    return child as unknown as StreamChildProcess;
  };
  return {
    spawnImpl,
    received: () => Buffer.concat(chunks).toString('utf8'),
  };
}

const tmpDirs: string[] = [];

async function tempOutputPath(name = 'out.tar.gz'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-stream-test-'));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('streamCommandOutputToFile', () => {
  test('writes stdout chunks to the output file and reports its size', async () => {
    const outputPath = await tempOutputPath();
    const { spawnImpl } = fakeDownloadSpawn({ chunks: ['hello ', 'world'] });

    const result = await streamCommandOutputToFile({
      argv: ['fake-dump'],
      outputPath,
      spawnImpl,
    });

    expect(result.bytes).toBe('hello world'.length);
    expect(await fs.readFile(outputPath, 'utf8')).toBe('hello world');
  });
  test('deletes the partial file and includes stderr on a non-zero exit', async () => {
    const outputPath = await tempOutputPath();
    const { spawnImpl } = fakeDownloadSpawn({
      chunks: ['partial'],
      code: 1,
      stderr: 'tar: short write: No space left on device',
    });

    const error = await streamCommandOutputToFile({
      argv: ['fake-tar'],
      outputPath,
      spawnImpl,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('exited with code 1');
    expect((error as Error).message).toContain('No space left on device');
    expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
  });

  test('deletes the partial file when the command is killed', async () => {
    const outputPath = await tempOutputPath();
    const { spawnImpl } = fakeDownloadSpawn({
      chunks: ['partial'],
      code: null,
      signal: 'SIGKILL',
    });

    const error = await streamCommandOutputToFile({
      argv: ['fake-tar'],
      outputPath,
      spawnImpl,
    }).catch((err: unknown) => err);

    expect((error as Error).message).toContain('SIGKILL');
    expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
  });
});

describe('maxBytes output cap', () => {
  test('fails and removes partial output when unsupported size is exceeded', async () => {
    const outputPath = await tempOutputPath();
    const { spawnImpl } = fakeDownloadSpawn({ chunks: ['12345', '67890'] });
    const error = await streamCommandOutputToFile({
      argv: ['fake-cat'],
      outputPath,
      spawnImpl,
      maxBytes: 8,
    }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/exceeded maximum of 8 bytes/i);
    expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
  });

  test('allows output exactly at the limit and caps remote streams', async () => {
    const exactPath = await tempOutputPath('exact.bin');
    const exact = fakeDownloadSpawn({ chunks: ['1234', '5678'] });
    const result = await streamCommandOutputToFile({
      argv: ['fake-cat'],
      outputPath: exactPath,
      spawnImpl: exact.spawnImpl,
      maxBytes: 8,
    });
    expect(result.bytes).toBe(8);

    const remotePath = await tempOutputPath('remote.bin');
    const remote = fakeDownloadSpawn({ chunks: ['123456'] });
    await expect(
      streamRemoteCommandToFile({
        username: 'deploy',
        host: '10.0.0.5',
        port: 22,
        identityKeyPath: '/tmp/lazybackup-ssh/id-test',
        remoteCommand: 'cat file',
        outputPath: remotePath,
        spawnImpl: remote.spawnImpl,
        maxBytes: 5,
      })
    ).rejects.toThrow(/exceeded maximum of 5 bytes/i);
    expect(await fs.stat(remotePath).catch(() => null)).toBeNull();
  });
});

describe('streamFileToCommandInput', () => {
  test('streams the file into stdin and waits for a zero exit', async () => {
    const inputPath = await tempOutputPath('in.tar.gz');
    await fs.writeFile(inputPath, 'archive-bytes');
    const { spawnImpl, received } = fakeUploadSpawn({});

    const result = await streamFileToCommandInput({
      argv: ['fake-extract'],
      inputPath,
      spawnImpl,
    });

    expect(result.stderr).toBe('');
    expect(received()).toBe('archive-bytes');
  });

  test('reports a non-zero exit with stderr', async () => {
    const inputPath = await tempOutputPath('in.tar.gz');
    await fs.writeFile(inputPath, 'archive-bytes');
    const { spawnImpl } = fakeUploadSpawn({
      code: 2,
      stderr: 'tar: corrupt archive',
    });

    await expect(
      streamFileToCommandInput({ argv: ['fake-extract'], inputPath, spawnImpl })
    ).rejects.toThrow(/exited with code 2: tar: corrupt archive/);
  });
});

describe('remote ssh wrappers', () => {
  test('builds the same ssh argv as rsync/scp (identity, -F /dev/null, pinned hosts)', async () => {
    const outputPath = await tempOutputPath();
    const { spawnImpl, invocations } = fakeDownloadSpawn({ chunks: ['ok'] });

    await streamRemoteCommandToFile({
      username: 'deploy',
      host: '10.0.0.5',
      port: 2222,
      identityKeyPath: '/tmp/lazybackup-ssh/id-test',
      remoteCommand: `docker volume inspect 'data' >/dev/null`,
      outputPath,
      spawnImpl,
    });

    expect(invocations).toHaveLength(1);
    const { command, args } = invocations[0]!;
    expect(command).toBe('ssh');
    expect(args).toContain('-p');
    expect(args[args.indexOf('-p') + 1]).toBe('2222');
    expect(args).toContain('-i');
    expect(args[args.indexOf('-i') + 1]).toBe('/tmp/lazybackup-ssh/id-test');
    expect(args).toContain('-F');
    expect(args[args.indexOf('-F') + 1]).toBe('/dev/null');
    expect(args).toContain('BatchMode=yes');
    expect(args.some((arg) => arg.startsWith('UserKnownHostsFile='))).toBe(true);
    expect(args.at(-2)).toBe('deploy@10.0.0.5');
    expect(args.at(-1)).toBe(`docker volume inspect 'data' >/dev/null`);
    expect(await fs.readFile(outputPath, 'utf8')).toBe('ok');
  });

  test('streams a local file into a remote command over ssh', async () => {
    const inputPath = await tempOutputPath('restore.tar.gz');
    await fs.writeFile(inputPath, 'restore-bytes');
    const { spawnImpl, received } = fakeUploadSpawn({});

    await streamFileToRemoteCommand({
      username: 'deploy',
      host: '10.0.0.5',
      port: 22,
      identityKeyPath: '/tmp/lazybackup-ssh/id-test',
      remoteCommand: 'docker run --rm -i alpine tar xzf - -C /data',
      inputPath,
      spawnImpl,
    });

    expect(received()).toBe('restore-bytes');
  });
});

describe('real spawn: fast writers and failure reporting', () => {
  test(
    'never loses the output of a command that writes and exits immediately',
    async () => {
      // Regression: the output directory was created (and stdin piped) with
      // awaits *after* spawn, so `printf abc` could exit before a reader was
      // attached; the run then reported success with a 0-byte file.
      for (let i = 0; i < 50; i++) {
        const outputPath = await tempOutputPath(`race-${i}.txt`);
        const result = await streamCommandOutputToFile({
          argv: ['sh', '-c', 'printf abc'],
          outputPath,
        });
        expect(result.bytes).toBe(3);
        expect(await fs.readFile(outputPath, 'utf8')).toBe('abc');
      }
    },
    30_000
  );

  test('streams a larger stdout without truncation', async () => {
    const outputPath = await tempOutputPath('large.bin');
    const result = await streamCommandOutputToFile({
      argv: ['sh', '-c', 'dd if=/dev/zero bs=1024 count=100 2>/dev/null'],
      outputPath,
    });

    expect(result.bytes).toBe(102_400);
    expect((await fs.stat(outputPath)).size).toBe(102_400);
  });

  test('reports a missing binary and does not leave a file behind', async () => {
    const outputPath = await tempOutputPath();
    const error = await streamCommandOutputToFile({
      argv: ['lazybackup-no-such-binary-for-tests'],
      outputPath,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/ENOENT|not found/i);
    expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
  });

  test('aborting mid-stream fails quickly and removes the partial file', async () => {
    const outputPath = await tempOutputPath();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    try {
      const error = await streamCommandOutputToFile({
        argv: ['sh', '-c', 'sleep 5'],
        outputPath,
        signal: controller.signal,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/abort/i);
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
    } finally {
      clearTimeout(timer);
    }
  });

  test(
    'reports the local write failure instead of the SIGTERM used to stop the remote command',
    async () => {
      const dir = await tempOutputPath('not-a-file');
      await fs.mkdir(dir);
      // A directory cannot be opened as a writable file: createWriteStream
      // fails after spawn, and the child is killed by us.
      const started = Date.now();
      const error = await streamCommandOutputToFile({
        argv: ['sh', '-c', 'sleep 5'],
        outputPath: dir,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/local write failed/i);
      expect((error as Error).message).not.toMatch(/SIGTERM/);
      expect(Date.now() - started).toBeLessThan(4_000);
    }
  );

  test('reports an unreadable input file instead of the resulting SIGTERM', async () => {
    const error = await streamFileToCommandInput({
      argv: ['sh', '-c', 'sleep 5'],
      inputPath: path.join(os.tmpdir(), 'lazybackup-missing-input-does-not-exist.tar.gz'),
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/cannot read .*ENOENT/);
    expect((error as Error).message).not.toMatch(/SIGTERM/);
  });

  test('prefers the remote exit code and stderr when stdin stops being consumed', async () => {
    const inputPath = await tempOutputPath('big-input.bin');
    await fs.writeFile(inputPath, Buffer.alloc(4 * 1024 * 1024, 7));

    await expect(
      streamFileToCommandInput({
        argv: ['sh', '-c', 'dd bs=1 count=1 of=/dev/null 2>/dev/null; echo boom >&2; exit 3'],
        inputPath,
      })
    ).rejects.toThrow(/exited with code 3: boom/);
  });

  test('keeps remote stderr that is written just before the process exits', async () => {
    const outputPath = await tempOutputPath('stderr-race.bin');
    const error = await streamCommandOutputToFile({
      // 20 KiB of stderr right before exiting: it must be read even though the
      // process 'exit' event can fire before the stderr pipe is drained.
      argv: ['sh', '-c', `head -c 20000 /dev/zero | tr '\\0' e >&2; exit 7`],
      outputPath,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/exited with code 7/);
    expect(message).toContain('stderr truncated');
    expect((message.match(/e/g) ?? []).length).toBeGreaterThanOrEqual(16_000);
  });

  test('says the remote exited before consuming the input when it succeeds early', async () => {
    const inputPath = await tempOutputPath('big-input.bin');
    await fs.writeFile(inputPath, Buffer.alloc(4 * 1024 * 1024, 7));

    await expect(
      streamFileToCommandInput({ argv: ['sh', '-c', 'exit 0'], inputPath })
    ).rejects.toThrow(/exited before consuming the input/);
  });
});
