/**
 * Streamed deduplicated landing: producers (database dump, Docker volume) pipe
 * their gzip bytes straight into `landChunkedArtifact`. Fake commands go
 * through the `spawnImpl` / `runShell` seams (never a child_process mock).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { pack as tarPack } from 'tar-stream';
import { gunzipSync, gzipSync } from 'zlib';
import {
  chunkManifestName,
  createLocalChunkStore,
  landChunkedArtifact,
  materializeChunkedArtifact,
  type ChunkStore,
} from '@/lib/dedup';
import { streamDatabaseDumpLocal, streamDatabaseDumpRemote } from '@/lib/database';
import { streamDockerVolume, streamDockerVolumeLocal } from '@/lib/docker/volumes';
import type { SshSession } from '@/lib/ssh/session';
import type { StreamChildProcess, StreamSpawn } from '@/lib/ssh/stream-command';
import { landStreamedDedupArchive, type ArchiveStreamProducer } from './dedup-archive-stream';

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

type FakeRun = {
  command: string;
  args: string[];
  signal?: AbortSignal;
  child: FakeChild;
};

/**
 * Fake producer process: writes `output` to stdout with backpressure, then
 * exits with `code` (unless `hang`). Honors the spawn signal like Node does.
 */
function fakeSpawn(options: {
  output: Buffer;
  code?: number;
  stderr?: string;
  hang?: boolean;
  slice?: number;
  onSlice?: () => Promise<void>;
}): { spawnImpl: StreamSpawn; runs: FakeRun[] } {
  const runs: FakeRun[] = [];
  const spawnImpl: StreamSpawn = (command, args, spawnOptions) => {
    const child = new FakeChild();
    runs.push({ command, args: [...args], signal: spawnOptions.signal, child });
    let done = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (done) return;
      done = true;
      child.stdout.end();
      if (options.stderr) child.stderr.write(options.stderr);
      child.stderr.end();
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    spawnOptions.signal?.addEventListener(
      'abort',
      () => {
        if (done) return;
        done = true;
        child.killed = true;
        child.stdout.destroy();
        child.stderr.destroy();
        const error = Object.assign(new Error('The operation was aborted'), {
          name: 'AbortError',
          code: 'ABORT_ERR',
        });
        child.emit('error', error);
        child.emit('close', null, 'SIGTERM');
      },
      { once: true }
    );
    void (async () => {
      await Promise.resolve();
      const slice = options.slice ?? 64 * 1024;
      for (let offset = 0; offset < options.output.length; offset += slice) {
        if (done) return;
        await options.onSlice?.();
        if (done) return;
        const ok = child.stdout.write(options.output.subarray(offset, offset + slice));
        if (!ok) await new Promise((resolve) => child.stdout.once('drain', resolve));
      }
      if (!options.hang) finish(options.code ?? 0, null);
    })();
    return child as unknown as StreamChildProcess;
  };
  return { spawnImpl, runs };
}

const tempDirs: string[] = [];
async function tempDir(prefix = 'lazybackup-dedup-stream-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const savedTmpdir = process.env.TMPDIR;
afterEach(async () => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function exists(filePath: string): Promise<boolean> {
  return fs
    .access(filePath)
    .then(() => true)
    .catch(() => false);
}

async function tarGz(members: Array<{ name: string; data: Buffer }>): Promise<Buffer> {
  const packer = tarPack();
  const out: Buffer[] = [];
  packer.on('data', (chunk: Buffer) => out.push(chunk));
  const ended = new Promise<void>((resolve) => packer.on('end', () => resolve()));
  for (const member of members) {
    await new Promise<void>((resolve, reject) =>
      packer.entry({ name: member.name, size: member.data.length }, member.data, (error) =>
        error ? reject(error) : resolve()
      )
    );
  }
  packer.finalize();
  await ended;
  return gzipSync(Buffer.concat(out), { level: 1 });
}

/** Lands a producer's stream into a local store; returns the store paths. */
async function landProducer<P>(
  produce: ArchiveStreamProducer<P>,
  archiveName: string,
  options: { store?: ChunkStore; baseDir?: string; packTargetBytes?: number } = {}
) {
  const baseDir = options.baseDir ?? (await tempDir());
  const store = options.store ?? createLocalChunkStore({ baseDir });
  const manifestRelPath = chunkManifestName(archiveName);
  const result = await landStreamedDedupArchive({
    produce,
    land: (input) =>
      landChunkedArtifact({
        archiveName,
        store,
        manifestRelPath,
        encryption: null,
        packTargetBytes: options.packTargetBytes ?? 512 * 1024,
        input: { kind: 'stream', open: input.open },
      }),
  });
  return { ...result, baseDir, store, manifestRelPath };
}

const target = { username: 'backup', host: 'db.example.test', port: 22, identityKeyPath: '/tmp/k' };
const pgConn = {
  engine: 'postgres' as const,
  client: 'native' as const,
  host: '127.0.0.1',
  user: 'app',
  password: 's3cret',
  database: 'app',
};
const passthroughPasswordFile = <T>(fn: (file: string) => Promise<T>) => fn('/tmp/pw');
const fakeSsh = {
  execCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
} as unknown as SshSession;
const okShell = async () => ({ code: 0, stdout: '', stderr: '' });

describe('streamed database dumps', () => {
  test('remote dump lands chunks and materializes back byte for byte', async () => {
    const sql = Buffer.from('CREATE TABLE t (id int);\n'.repeat(40_000));
    const gz = gzipSync(sql);
    const fake = fakeSpawn({ output: gz, stderr: 'pg_dump: note' });
    const landed = await landProducer(
      (sink, signal) =>
        streamDatabaseDumpRemote({
          ssh: fakeSsh,
          conn: pgConn,
          sink,
          target,
          signal,
          spawnImpl: fake.spawnImpl,
          archiveName: 'app.sql.gz',
          withPasswordFile: passthroughPasswordFile,
        }),
      'app.sql.gz'
    );
    expect(landed.bytes).toBe(gz.length);
    expect(landed.produced.bytes).toBe(gz.length);
    expect(landed.produced.inspection.selfTest?.kind).toBe('gzip');
    expect(landed.produced.stderr).toContain('pg_dump: note');
    // The remote command keeps the pipeline status file (dump exit, not gzip's).
    const remoteCommand = fake.runs[0]!.args.at(-1)!;
    expect(remoteCommand).toContain('status=$(mktemp');
    expect(remoteCommand).toContain('PGPASSFILE=');

    const out = await tempDir();
    const materialized = await materializeChunkedArtifact({
      store: landed.store,
      manifestRelPath: landed.manifestRelPath,
      expectedManifestSha256: landed.landed.manifestSha256,
      outputDir: out,
    });
    expect(gunzipSync(await fs.readFile(materialized.localPath)).equals(sql)).toBe(true);
  });

  test('a failed pipeline status (valid gzip, non-zero exit) errors the stream: no manifest', async () => {
    // gzip closed its stream cleanly, but pg_dump failed: the remote status
    // check makes ssh exit 1. That must never look like a complete dump.
    const gz = gzipSync(Buffer.from('-- partial dump\n'));
    const fake = fakeSpawn({ output: gz, code: 1, stderr: 'pg_dump: error: connection refused' });
    const baseDir = await tempDir();
    await expect(
      landProducer(
        (sink, signal) =>
          streamDatabaseDumpRemote({
            ssh: fakeSsh,
            conn: pgConn,
            sink,
            target,
            signal,
            spawnImpl: fake.spawnImpl,
            archiveName: 'app.sql.gz',
            withPasswordFile: passthroughPasswordFile,
          }),
        'app.sql.gz',
        { baseDir }
      )
    ).rejects.toThrow(
      'Failed to dump database app: SSH command failed: exited with code 1: pg_dump: error: connection refused'
    );
    expect(await exists(path.join(baseDir, chunkManifestName('app.sql.gz')))).toBe(false);
  });

  test('local dump with a non-zero exit errors the stream: no manifest', async () => {
    const gz = gzipSync(Buffer.from('x'.repeat(300_000)));
    const fake = fakeSpawn({ output: gz, code: 2, stderr: 'mysqldump: Got error: 1045' });
    const baseDir = await tempDir();
    await expect(
      landProducer(
        (sink, signal) =>
          streamDatabaseDumpLocal(
            { ...pgConn, engine: 'mysql' },
            { sink, signal, spawnImpl: fake.spawnImpl, archiveName: 'app.sql.gz' }
          ),
        'app.sql.gz',
        { baseDir }
      )
    ).rejects.toThrow('Failed to dump database app: Database dump failed: exited with code 2');
    expect(await exists(path.join(baseDir, chunkManifestName('app.sql.gz')))).toBe(false);
    const [run] = fake.runs;
    expect(run!.command).toBe('/bin/sh');
    expect(run!.args[1]).toContain('status=$(mktemp');
    expect(run!.args[1]).toContain('--defaults-extra-file=');
    // Native local clients keep the process PATH.
    expect(run!.args[1]).not.toContain('PATH="/usr/local/sbin');
  });
});

describe('streamed Docker volumes', () => {
  test('remote volume lands and its tar.gz self-test runs in the same pass', async () => {
    const data = randomBytes(700 * 1024);
    const gz = await tarGz([{ name: 'data/file.bin', data }]);
    const fake = fakeSpawn({ output: gz });
    const landed = await landProducer(
      (sink, signal) =>
        streamDockerVolume({
          ssh: fakeSsh,
          volumeName: 'appdata',
          sink,
          target,
          signal,
          spawnImpl: fake.spawnImpl,
          archiveName: 'appdata.tar.gz',
        }),
      'appdata.tar.gz'
    );
    expect(landed.produced.inspection.selfTest).toEqual({
      kind: 'tar.gz',
      members: 1,
      bytes: gz.length,
    });
    expect(landed.landed.stats.rawBytes).toBe(gunzipSync(gz).length);
  });

  test('a failed tar.gz self-test fails the run with no manifest', async () => {
    const notTar = gzipSync(Buffer.from('this is not a tar archive at all'.repeat(100)));
    const fake = fakeSpawn({ output: notTar });
    const baseDir = await tempDir();
    await expect(
      landProducer(
        (sink, signal) =>
          streamDockerVolumeLocal('appdata', [], okShell, {
            sink,
            signal,
            spawnImpl: fake.spawnImpl,
            archiveName: 'appdata.tar.gz',
          }),
        'appdata.tar.gz',
        { baseDir }
      )
    ).rejects.toThrow('Archive self-test failed');
    expect(await exists(path.join(baseDir, chunkManifestName('appdata.tar.gz')))).toBe(false);
  });

  test('a landing failure kills the producer and reports the landing error', async () => {
    const gz = await tarGz([{ name: 'big.bin', data: randomBytes(3 * 1024 * 1024) }]);
    const fake = fakeSpawn({ output: gz });
    const baseDir = await tempDir();
    const real = createLocalChunkStore({ baseDir });
    const failingStore: ChunkStore = Object.assign(Object.create(real), {
      putPack: async () => {
        throw new Error('destination full');
      },
    });
    await expect(
      landProducer(
        (sink, signal) =>
          streamDockerVolumeLocal('appdata', [], okShell, {
            sink,
            signal,
            spawnImpl: fake.spawnImpl,
            archiveName: 'appdata.tar.gz',
          }),
        'appdata.tar.gz',
        { store: failingStore, packTargetBytes: 256 * 1024 }
      )
    ).rejects.toThrow('destination full');
    expect(fake.runs[0]!.signal?.aborted).toBe(true);
    expect(fake.runs[0]!.child.killed).toBe(true);
    expect(await exists(path.join(baseDir, chunkManifestName('appdata.tar.gz')))).toBe(false);
  });

  test('stream mode never stages the full archive in the temp dir', async () => {
    const tmp = await tempDir('lazybackup-dedup-stream-tmpdir-');
    process.env.TMPDIR = tmp;
    expect(os.tmpdir()).toBe(tmp);
    // Random data does not compress: the gzip is ~as large as the volume.
    const gz = await tarGz([{ name: 'random.bin', data: randomBytes(8 * 1024 * 1024) }]);

    const tmpBytes = async (): Promise<number> => {
      let total = 0;
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(full);
          else total += (await fs.stat(full).catch(() => ({ size: 0 }))).size;
        }
      };
      await walk(tmp);
      return total;
    };
    let peak = 0;
    const fake = fakeSpawn({
      output: gz,
      slice: 256 * 1024,
      onSlice: async () => {
        peak = Math.max(peak, await tmpBytes());
      },
    });
    const baseDir = await fs.mkdtemp(path.join(savedTmpdir ?? '/tmp', 'lazybackup-dest-'));
    tempDirs.push(baseDir);
    const landed = await landProducer(
      (sink, signal) =>
        streamDockerVolumeLocal('appdata', [], okShell, {
          sink,
          signal,
          spawnImpl: fake.spawnImpl,
          archiveName: 'appdata.tar.gz',
        }),
      'appdata.tar.gz',
      { baseDir, packTargetBytes: 1024 * 1024 }
    );
    expect(landed.bytes).toBe(gz.length);
    expect(landed.landed.stats.packsWritten).toBeGreaterThan(2);
    // Only a few in-flight packs (~1 MiB each here), never the 8 MiB archive.
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThan(gz.length / 2);
    expect(await tmpBytes()).toBe(0);
    const leftovers = await fs.readdir(tmp);
    expect(leftovers.filter((name) => !name.startsWith('lazybackup-dedup-land-'))).toEqual([]);
  });
});
