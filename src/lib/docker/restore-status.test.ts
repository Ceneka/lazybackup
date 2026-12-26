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
import { DockerVolumeArchiveError, restoreDockerVolume, restoreDockerVolumeLocal } from './volumes';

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

  test('rejects an unsafe member before streaming or touching the host', async () => {
    const commands: string[] = [];
    const ssh = fakeSsh(commands);
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-test-'));
    const inputPath = path.join(tmpDir, 'unsafe.tar.gz');
    await writeTarGz(inputPath, [
      { header: { name: 'data/file.txt' }, body: 'ok' },
      { header: { type: 'symlink', name: 'data/link', linkname: '/etc' } },
      { header: { name: 'data/link/passwd' }, body: 'x' },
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
      expect((error as Error).message).toMatch(/through a symlink/i);
      // Validation runs before `docker info` and before any stream starts.
      expect(commands).toEqual([]);
      expect(spawned).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('restoreDockerVolumeLocal: existing volume (TAR-13)', () => {
  async function restore(options: { listing?: string; listCode?: number; usedBy?: string[] }) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-docker-test-'));
    const inputPath = path.join(tmpDir, 'vol.tar.gz');
    await writeTarGz(inputPath, [
      { header: { type: 'directory', name: './conf/' } },
      { header: { name: './conf/app.ini' }, body: 'ok' },
      { header: { name: './implied/x' }, body: 'ok' },
      { header: { name: './cache' }, body: 'ok' },
      { header: { type: 'symlink', name: './abs', linkname: '/usr/share' } },
    ]);
    const spawned: string[] = [];
    const spawnImpl: StreamSpawn = (_command, args) => {
      const script = args.join(' ');
      const child = new FakeChild();
      const listing = script.includes('-print0');
      spawned.push(listing ? 'list' : 'extract');
      child.stdin.resume();
      queueMicrotask(() => {
        if (listing) child.stdout.write(options.listing ?? '\0');
        child.stdout.end();
        child.stderr.end();
        setTimeout(() => child.emit('close', listing ? (options.listCode ?? 0) : 0, null), 5);
      });
      return child as unknown as StreamChildProcess;
    };
    const result = await restoreDockerVolumeLocal(
      'vol',
      { kind: 'file', path: inputPath },
      {
        spawnImpl,
        runShell: async (command) => ({
          code: 0,
          stderr: '',
          stdout: command.includes('docker ps')
            ? ['LB_VOLUME_FOUND', ...(options.usedBy ?? []).map((n) => `LB_VOLUME_USER ${n}`)].join('\n')
            : '',
        }),
      }
    ).catch((error: unknown) => error as Error);
    await fs.rm(tmpDir, { recursive: true, force: true });
    return { result, spawned };
  }

  test('a folder on one side only is refused before anything is extracted', async () => {
    const { result, spawned } = await restore({
      listing: './cache\0./conf\0./other\0' + '\0' + './implied\0./abs\0./other/f\0',
    });
    expect(result).toBeInstanceOf(DockerVolumeArchiveError);
    const message = (result as Error).message;
    expect(message).toContain('2 path(s)');
    expect(message).toContain('"cache" (a folder in the volume, a file or link in the backup)');
    expect(message).toContain('"implied" (a file or link in the volume, a folder in the backup)');
    expect(message).toContain('Nothing was changed');
    expect(spawned).toEqual(['list']);
  });

  test('matching paths restore, naming the containers that use the volume', async () => {
    const { result, spawned } = await restore({
      listing: './conf\0./implied\0' + '\0' + './cache\0./abs\0./conf/app.ini\0',
      usedBy: ['web', 'worker'],
    });
    expect(result).not.toBeInstanceOf(Error);
    expect((result as { notes: string[] }).notes.join('\n')).toContain(
      'in use by running container(s): web, worker'
    );
    expect(spawned).toEqual(['list', 'extract']);
  });

  test('a listing that fails is noted and the restore continues', async () => {
    const { result, spawned } = await restore({ listCode: 125 });
    expect((result as { notes: string[] }).notes.join('\n')).toContain('could not list volume vol');
    expect(spawned).toEqual(['list', 'extract']);
  });
});
