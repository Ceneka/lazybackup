/**
 * Restore consumers with a stream input (deduplicated artifact streamed from
 * its chunk store): a failing or corrupt verification pass must never start
 * the load/extract. Asserted through the spawn/ssh/runShell seams.
 */
import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import { promisify } from 'util';
import { gunzipSync, gzipSync } from 'zlib';
import { pack } from 'tar-stream';
import type { StreamChildProcess, StreamSpawn } from '@/lib/ssh/stream-command';
import { restoreDockerVolume, restoreDockerVolumeLocal } from '@/lib/docker/volumes';
import {
  buildRestoreDatabaseStreamCommand,
  restoreDatabaseLocal,
  restoreDatabaseRemote,
  type DatabaseConnection,
} from '@/lib/database';
import type { RestoreArtifactStreamInput } from './restore-input';

const execFileAsync = promisify(execFile);

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  kill(): boolean {
    return true;
  }
}

/** Fake spawn that drains stdin and exits 0 when it ends. */
function recordingSpawn() {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const received: Buffer[] = [];
  const spawnImpl: StreamSpawn = (command, args) => {
    calls.push({ command, args });
    const child = new FakeChild();
    child.stdin.on('data', (chunk: Buffer) => received.push(chunk));
    child.stdin.on('end', () => {
      queueMicrotask(() => {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      });
    });
    return child as unknown as StreamChildProcess;
  };
  return { spawnImpl, calls, received: () => Buffer.concat(received) };
}

function streamInput(
  parts: Buffer[],
  options?: { failAfter?: number; rawSize?: number | null }
): RestoreArtifactStreamInput & { opens: () => number } {
  let opens = 0;
  return {
    kind: 'stream',
    label: 'app.sql.gz',
    rawSize: options?.rawSize ?? null,
    size: null,
    opens: () => opens,
    open: () => {
      opens += 1;
      const failAfter = options?.failAfter;
      let index = 0;
      return new Readable({
        read() {
          if (failAfter !== undefined && index >= failAfter) {
            this.destroy(
              new Error('Chunk integrity check failed: chunk abc in db.sql.gz.chunks.json does not match its sha256')
            );
            return;
          }
          if (index >= parts.length) {
            this.push(null);
            return;
          }
          this.push(parts[index++]!);
        },
      });
    },
  };
}

async function tarGzBytes(entries: Array<{ name: string; body: string }>): Promise<Buffer> {
  const archive = pack();
  for (const entry of entries) archive.entry({ name: entry.name }, entry.body);
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(chunk as Buffer);
  return gzipSync(Buffer.concat(chunks));
}

function trackingSsh() {
  const commands: string[] = [];
  return {
    commands,
    ssh: {
      putFile: async () => {},
      execCommand: async (cmd: string) => {
        commands.push(cmd);
        if (cmd.includes('mktemp')) {
          return { code: 0, signal: null, stdout: '/tmp/lazybackup-dbpw-test\n', stderr: '' };
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    },
  };
}

const target = { username: 'u', host: 'h', port: 22, identityKeyPath: '/tmp/fake-key' };

function pgConn(): DatabaseConnection {
  return {
    engine: 'postgres',
    client: 'native',
    host: '127.0.0.1',
    port: 5432,
    user: 'app',
    password: 'pw',
    database: 'app',
  };
}

describe('Docker volume restore with a stream input', () => {
  test('remote: a failing verification pass never reaches the host', async () => {
    const bytes = await tarGzBytes([{ name: 'data/a.txt', body: 'x'.repeat(50_000) }]);
    const input = streamInput([bytes.subarray(0, 100), bytes.subarray(100)], { failAfter: 1 });
    const { ssh, commands } = trackingSsh();
    const spawn = recordingSpawn();
    const error = await restoreDockerVolume({
      ssh: ssh as never,
      volumeName: 'vol',
      input,
      target,
      spawnImpl: spawn.spawnImpl,
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('Chunk integrity check failed');
    expect(commands).toEqual([]);
    expect(spawn.calls).toEqual([]);
    expect(input.opens()).toBe(1);
  });

  test('remote: verify pass, then a second pass streams the same bytes', async () => {
    const bytes = await tarGzBytes([{ name: 'data/a.txt', body: 'hello' }]);
    const input = streamInput([bytes]);
    const { ssh } = trackingSsh();
    const spawn = recordingSpawn();
    await restoreDockerVolume({
      ssh: ssh as never,
      volumeName: 'vol',
      input,
      target,
      spawnImpl: spawn.spawnImpl,
    });
    expect(input.opens()).toBe(2);
    expect(spawn.calls.length).toBe(1);
    expect(spawn.received().equals(bytes)).toBe(true);
  });

  test('local: a corrupt stream never runs docker or the extract', async () => {
    const bytes = await tarGzBytes([{ name: 'data/a.txt', body: 'hello' }]);
    const corrupt = Buffer.from(bytes);
    corrupt[corrupt.length - 6] ^= 0xff; // gzip CRC
    const input = streamInput([corrupt]);
    const shellCommands: string[] = [];
    const spawn = recordingSpawn();
    const error = await restoreDockerVolumeLocal('vol', input, {
      runShell: async (cmd) => {
        shellCommands.push(cmd);
        return { stdout: '', stderr: '', code: 0 };
      },
      spawnImpl: spawn.spawnImpl,
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect(shellCommands).toEqual([]);
    expect(spawn.calls).toEqual([]);
  });
});

describe('database restore with a stream input', () => {
  test('remote postgres: a failing verification pass never connects or loads', async () => {
    const sql = gzipSync(Buffer.from('SELECT 1;\n'.repeat(1000)));
    const input = streamInput([sql.subarray(0, 50), sql.subarray(50)], { failAfter: 1 });
    const { ssh, commands } = trackingSsh();
    const spawn = recordingSpawn();
    const error = await restoreDatabaseRemote({
      ssh: ssh as never,
      conn: pgConn(),
      input,
      target,
      spawnImpl: spawn.spawnImpl,
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('gzip integrity check');
    expect(error!.message).toContain('Chunk integrity check failed');
    expect(commands).toEqual([]);
    expect(spawn.calls).toEqual([]);
  });

  test('remote postgres: concatenated gzip members verify, then load in a second pass', async () => {
    const parts = [gzipSync(Buffer.from('SELECT 1;\n')), gzipSync(Buffer.from('SELECT 2;\n'))];
    const input = streamInput(parts);
    const { ssh } = trackingSsh();
    const spawn = recordingSpawn();
    await restoreDatabaseRemote({
      ssh: ssh as never,
      conn: pgConn(),
      input,
      target,
      spawnImpl: spawn.spawnImpl,
    });
    expect(input.opens()).toBe(2);
    expect(spawn.calls.length).toBe(1);
    const sql = gunzipSync(spawn.received()).toString();
    expect(sql).toContain('BEGIN;\nSELECT 1;\nSELECT 2;\n');
    expect(sql.endsWith('\nCOMMIT;\n')).toBe(true);
  });

  test('local postgres: a truncated stream never starts the client', async () => {
    const sql = gzipSync(Buffer.from('SELECT 1;\n'.repeat(1000)));
    const input = streamInput([sql.subarray(0, Math.floor(sql.length / 2))]);
    const spawn = recordingSpawn();
    const error = await restoreDatabaseLocal(pgConn(), input, {
      spawnImpl: spawn.spawnImpl,
    }).catch((err: unknown) => err as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain('gzip integrity check');
    expect(spawn.calls).toEqual([]);
  });

  test('local postgres: verified stream loads in one transaction that ends with COMMIT', async () => {
    const sql = gzipSync(Buffer.from('SELECT 1;\n'));
    const input = streamInput([sql]);
    const spawn = recordingSpawn();
    await restoreDatabaseLocal(pgConn(), input, { spawnImpl: spawn.spawnImpl });
    expect(input.opens()).toBe(2);
    expect(spawn.calls.length).toBe(1);
    const script = spawn.calls[0]!.args.join(' ');
    expect(script).toContain('psql');
    const loaded = spawn.received().toString();
    expect(loaded).toContain('BEGIN;\nSELECT 1;\n');
    expect(loaded.endsWith('\nCOMMIT;\n')).toBe(true);
  });

  test('remote SQLite command gates the rename on the raw size', () => {
    const command = buildRestoreDatabaseStreamCommand(
      { engine: 'sqlite', client: 'native', user: 'sqlite', database: '/data/app.db' },
      { expectedRawBytes: 12345 }
    );
    const sizeCheck = command.indexOf('[ "$sz" = "12345" ]');
    expect(sizeCheck).toBeGreaterThan(0);
    expect(sizeCheck).toBeLessThan(command.indexOf('mv -f'));
  });

  describe('local SQLite (real sh + gzip)', () => {
    const sqliteConn = (database: string): DatabaseConnection => ({
      engine: 'sqlite',
      client: 'native',
      user: 'sqlite',
      database,
    });

    test('a stream that fails at a gzip member boundary leaves the live file untouched', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-stream-'));
      try {
        const live = path.join(dir, 'app.db');
        await fs.writeFile(live, 'PRECIOUS');
        const first = Buffer.from('first-half-');
        const second = Buffer.from('second-half');
        const input = streamInput([gzipSync(first), gzipSync(second)], {
          failAfter: 1,
          rawSize: first.length + second.length,
        });
        const error = await restoreDatabaseLocal(sqliteConn(live), input).catch(
          (err: unknown) => err as Error
        );
        expect(error).toBeInstanceOf(Error);
        expect(await fs.readFile(live, 'utf8')).toBe('PRECIOUS');
        expect((await fs.readdir(dir)).filter((name) => name.includes('.restore-'))).toEqual([]);
        // Single pass: no separate verification read for SQLite.
        expect(input.opens()).toBe(1);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    test('a short (but valid) stream is refused by the size gate', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-stream-'));
      try {
        const live = path.join(dir, 'app.db');
        await fs.writeFile(live, 'PRECIOUS');
        const input = streamInput([gzipSync(Buffer.from('short'))], { rawSize: 999 });
        const error = await restoreDatabaseLocal(sqliteConn(live), input).catch(
          (err: unknown) => err as Error
        );
        expect(error?.message).toContain('incomplete');
        expect(await fs.readFile(live, 'utf8')).toBe('PRECIOUS');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    test('a complete stream replaces the database', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-stream-'));
      try {
        const live = path.join(dir, 'app.db');
        await fs.writeFile(live, 'OLD');
        const a = Buffer.from('new-');
        const b = Buffer.from('database');
        const input = streamInput([gzipSync(a), gzipSync(b)], { rawSize: a.length + b.length });
        await restoreDatabaseLocal(sqliteConn(live), input);
        expect(await fs.readFile(live, 'utf8')).toBe('new-database');
        const { stdout } = await execFileAsync('ls', [dir]);
        expect(stdout.trim()).toBe('app.db');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });
});
