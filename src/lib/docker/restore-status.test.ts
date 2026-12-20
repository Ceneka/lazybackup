import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import { createGzip } from 'zlib';
import { pack } from 'tar-stream';
import type { StreamChildProcess, StreamSpawn } from '@/lib/ssh/stream-command';
import { DockerVolumeArchiveError, restoreDockerVolume } from './volumes';

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

async function writeTarGz(
  archivePath: string,
  entries: Array<{ header: { type?: string; name: string; linkname?: string }; body?: string }>
): Promise<void> {
  const archive = pack();
  const writing = pipeline(archive, createGzip(), createWriteStream(archivePath));
  for (const entry of entries) archive.entry(entry.header, entry.body ?? '');
  archive.finalize();
  await writing;
}

function fakeSsh(commands: string[]) {
  return {
    execCommand: async (cmd: string) => {
      commands.push(cmd);
      return { code: 0, signal: null, stdout: '', stderr: '' };
    },
  };
}

const target = {
  username: 'u',
  host: 'h',
  port: 22,
  identityKeyPath: '/tmp/fake-key',
};

describe('restoreDockerVolume exit status', () => {
  test('a helper killed by a signal is not reported as success', async () => {
    const commands: string[] = [];
    const ssh = fakeSsh(commands);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-test-'));
    const inputPath = path.join(tmpDir, 'vol.tar.gz');
    await writeTarGz(inputPath, [
      { header: { name: 'data/file.txt' }, body: 'ok' },
    ]);

    const spawnImpl: StreamSpawn = () => {
      const child = new FakeChild();
      // docker/tar killed mid-extract (OOM, host reboot, connection drop).
      queueMicrotask(() => {
        child.emit('close', null, 'SIGKILL');
      });
      return child as unknown as StreamChildProcess;
    };

    try {
      const error = await restoreDockerVolume({
        ssh: ssh as never,
        volumeName: 'vol',
        input: { kind: 'file', path: inputPath },
        target,
        spawnImpl,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('SIGKILL');
      // Streaming extraction has no rollback: say so instead of implying the
      // volume was left untouched.
      expect((error as Error).message).toContain('may be partially restored');
      expect(commands.some((c) => c.includes('docker info'))).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('restoreDockerVolume archive safety', () => {
  test('honors an aborted signal before touching the host', async () => {
    const commands: string[] = [];
    const ssh = fakeSsh(commands);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-test-'));
    const inputPath = path.join(tmpDir, 'vol.tar.gz');
    await writeTarGz(inputPath, [
      { header: { name: 'data/file.txt' }, body: 'ok' },
    ]);
    const controller = new AbortController();
    controller.abort(new Error('cancelled restore'));

    try {
      await expect(
        restoreDockerVolume({
          ssh: ssh as never,
          volumeName: 'vol',
          input: { kind: 'file', path: inputPath },
          target,
          signal: controller.signal,
          spawnImpl: () => new FakeChild() as unknown as StreamChildProcess,
        })
      ).rejects.toThrow('cancelled restore');
      expect(commands).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test('rejects an absolute symlink target before streaming or touching the host', async () => {
    const commands: string[] = [];
    const ssh = fakeSsh(commands);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-test-'));
    const inputPath = path.join(tmpDir, 'unsafe.tar.gz');
    await writeTarGz(inputPath, [
      { header: { name: 'data/file.txt' }, body: 'ok' },
      { header: { type: 'symlink', name: 'data/link', linkname: '/etc/passwd' } },
    ]);
    let spawned = false;
    const spawnImpl: StreamSpawn = () => {
      spawned = true;
      return new FakeChild() as unknown as StreamChildProcess;
    };

    try {
      const error = await restoreDockerVolume({
        ssh: ssh as never,
        volumeName: 'vol',
        input: { kind: 'file', path: inputPath },
        target,
        spawnImpl,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(DockerVolumeArchiveError);
      expect((error as Error).message).toMatch(/absolute/i);
      // Validation runs before `docker info` and before any stream starts.
      expect(commands).toEqual([]);
      expect(spawned).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
