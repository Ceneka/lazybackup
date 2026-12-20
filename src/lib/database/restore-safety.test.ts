import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { gzipSync } from 'zlib';
import {
  buildRestoreDatabaseCommand,
  buildRestoreSqliteCommand,
  restoreDatabaseLocal,
  restoreDatabaseRemote,
  type DatabaseConnection,
} from './index';
import type {
  StreamChildProcess,
  StreamSpawn,
} from '@/lib/ssh/stream-command';

function sqliteConn(dbPath: string): DatabaseConnection {
  return {
    engine: 'sqlite',
    client: 'native',
    user: 'sqlite',
    database: dbPath,
  };
}

function postgresConn(): DatabaseConnection {
  return {
    engine: 'postgres',
    client: 'native',
    host: '127.0.0.1',
    port: 5432,
    user: 'app',
    password: 'secret',
    database: 'app',
  };
}

/** A gzip stream that is cut off mid-deflate: decompression starts, then fails. */
async function writeTruncatedGzip(file: string): Promise<void> {
  const full = gzipSync(Buffer.from('SELECT 1;\n'.repeat(2_000)));
  await fs.writeFile(file, full.subarray(0, Math.floor(full.length * 0.6)));
}

describe('sqlite restore is not atomic today', () => {
  test('a corrupt archive must not truncate the live database', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-restore-'));
    const liveDb = path.join(dir, 'app.db');
    const corrupt = path.join(dir, 'app.sqlite.gz');
    const precious = 'PRECIOUS-LIVE-DATA';
    try {
      await fs.writeFile(liveDb, precious);
      await writeTruncatedGzip(corrupt);

      await expect(restoreDatabaseLocal(sqliteConn(liveDb), { kind: 'file', path: corrupt })).rejects.toThrow();

      // The failed restore must leave the original database untouched.
      const after = await fs.readFile(liveDb, 'utf8');
      expect(after).toBe(precious);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('sqlite restore writes via a temp file and renames', () => {
    const cmd = buildRestoreSqliteCommand('/var/lib/app/data.db', '/tmp/data.sqlite.gz');
    expect(cmd).toContain('mktemp');
    expect(cmd).toMatch(/mv /);
  });
});

describe('non-sqlite restores verify the archive before touching the database', () => {
  test('postgres restore command checks gzip integrity first', () => {
    const cmd = buildRestoreDatabaseCommand(postgresConn(), '/tmp/app.sql.gz');
    expect(cmd).toMatch(/gzip -t/);
  });

  test('mysql restore command checks gzip integrity first', () => {
    const cmd = buildRestoreDatabaseCommand(
      { ...postgresConn(), engine: 'mysql', client: 'native', password: null },
      '/tmp/app.sql.gz'
    );
    expect(cmd).toMatch(/gzip -t/);
  });

  test('docker-client restore command checks gzip integrity first', () => {
    const cmd = buildRestoreDatabaseCommand(
      { ...postgresConn(), client: 'docker', container: 'db' },
      '/tmp/app.sql.gz'
    );
    expect(cmd).toMatch(/gzip -t/);
  });
});

describe('remote restore exit status', () => {
  class FakeChild extends EventEmitter {
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly stdin = new PassThrough();
    kill(): boolean {
      return true;
    }
  }

  function fakeUploadSpawn(result: {
    code?: number | null;
    signal?: NodeJS.Signals | null;
    stderr?: string;
  }): { spawnImpl: StreamSpawn; received: () => Buffer } {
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
    return { spawnImpl, received: () => Buffer.concat(chunks) };
  }

  test('a client killed by a signal is not reported as success', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-restore-'));
    const archivePath = path.join(dir, 'app.sql.gz');
    await fs.writeFile(archivePath, gzipSync(Buffer.from('SELECT 1;\n')));
    const ssh = {
      putFile: async () => {},
      execCommand: async (cmd: string) => {
        if (cmd.includes('mktemp')) {
          return {
            code: 0,
            signal: null,
            stdout: '/tmp/lazybackup-dbpw-test\n',
            stderr: '',
          };
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    // psql was OOM-killed mid-restore: the SSH channel reported code=null, and
    // the streamed ssh exits with a signal too.
    const { spawnImpl } = fakeUploadSpawn({ code: null, signal: 'SIGKILL' });

    try {
      await expect(
        restoreDatabaseRemote({
          ssh: ssh as never,
          conn: postgresConn(),
          input: { kind: 'file', path: archivePath },
          target: {
            username: 'deploy',
            host: '10.0.0.5',
            port: 22,
            identityKeyPath: '/tmp/lazybackup-ssh/id-test',
          },
          spawnImpl,
        })
      ).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('a corrupt archive is rejected before the remote client sees any bytes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-restore-'));
    const archivePath = path.join(dir, 'app.sql.gz');
    const full = gzipSync(Buffer.from('SELECT 1;\n'.repeat(2_000)));
    await fs.writeFile(archivePath, full.subarray(0, Math.floor(full.length * 0.6)));
    let sshUsed = false;
    let spawned = false;
    const ssh = {
      putFile: async () => {},
      execCommand: async () => {
        sshUsed = true;
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const spawnImpl: StreamSpawn = () => {
      spawned = true;
      throw new Error('ssh must not be spawned');
    };

    try {
      await expect(
        restoreDatabaseRemote({
          ssh: ssh as never,
          conn: postgresConn(),
          input: { kind: 'file', path: archivePath },
          target: {
            username: 'deploy',
            host: '10.0.0.5',
            port: 22,
            identityKeyPath: '/tmp/lazybackup-ssh/id-test',
          },
          spawnImpl,
        })
      ).rejects.toThrow(/gzip integrity/);
      expect(sshUsed).toBe(false);
      expect(spawned).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('streams the archive to the remote client instead of copying it', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-restore-'));
    const archivePath = path.join(dir, 'app.sql.gz');
    const payload = gzipSync(Buffer.from('SELECT 1;\n'));
    await fs.writeFile(archivePath, payload);
    const sshCommands: string[] = [];
    const ssh = {
      putFile: async () => {},
      execCommand: async (cmd: string) => {
        sshCommands.push(cmd);
        if (cmd.includes('mktemp')) {
          return {
            code: 0,
            signal: null,
            stdout: '/tmp/lazybackup-dbpw-test\n',
            stderr: '',
          };
        }
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    };
    const { spawnImpl, received } = fakeUploadSpawn({ code: 0 });

    try {
      const result = await restoreDatabaseRemote({
        ssh: ssh as never,
        conn: postgresConn(),
        input: { kind: 'file', path: archivePath },
        target: {
          username: 'deploy',
          host: '10.0.0.5',
          port: 22,
          identityKeyPath: '/tmp/lazybackup-ssh/id-test',
        },
        spawnImpl,
      });

      expect(result.stderr).toBe('');
      // The artifact itself is piped, never scp'd into a remote temp dir.
      expect(received().equals(payload)).toBe(true);
      expect(sshCommands.some((cmd) => cmd.includes('mktemp -d /tmp/lazybackup-db-'))).toBe(
        false
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
