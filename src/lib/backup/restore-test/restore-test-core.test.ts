import { afterAll, describe, expect, test } from 'bun:test';
import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createWriteStream } from 'fs';
import { pipeline } from 'stream/promises';
import { createGzip, gzipSync } from 'zlib';
import { promisify } from 'util';
import { pack } from 'tar-stream';
import { withoutRepoGitEnv } from '@/lib/git/ssh-env';
import type { RestoreTestDockerHost } from './command';

const execFileAsync = promisify(execFile);
process.env.NEXT_RUNTIME = 'nodejs';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-restore-test-core-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;

const { checkRestoreArchive, gunzipInputToFile } = await import('./archive');
const { testSqliteRestoreArtifact } = await import('./sqlite');
const { testGitRestoreArtifact } = await import('./git');
const { testLocalPathTree } = await import('./tree');
const {
  cleanupRestoreTestContainers,
  markRestoreTestContainerActive,
  openLocalDockerHost,
  restoreTestContainerName,
  startRestoreTestContainerCleanup,
  unmarkRestoreTestContainerActive,
} = await import('./command');
const {
  collectMysqlStats,
  collectPostgresStats,
  dumpDeclaresTables,
  peekDumpText,
} = await import('./database');

afterAll(async () => {
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  await fs.rm(root, { recursive: true, force: true });
});

async function writeTarGz(
  archivePath: string,
  entries: Array<{
    header: Parameters<ReturnType<typeof pack>['entry']>[0];
    body?: string;
  }>
): Promise<void> {
  const archive = pack();
  const done = pipeline(archive, createGzip(), createWriteStream(archivePath));
  for (const entry of entries) {
    archive.entry(entry.header, entry.body ?? '');
  }
  archive.finalize();
  await done;
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...withoutRepoGitEnv(process.env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Restore Test',
    GIT_AUTHOR_EMAIL: 'restore-test@example.com',
    GIT_COMMITTER_NAME: 'Restore Test',
    GIT_COMMITTER_EMAIL: 'restore-test@example.com',
  };
}

describe('restore-test local Docker host', () => {
  test('reports the socket mount and SSH options when Docker is unreachable', async () => {
    const logs: string[] = [];
    const unavailable: string[] = [];
    const host = await openLocalDockerHost({
      log: (line: string) => logs.push(line),
      onUnavailable: (message: string) => unavailable.push(message),
      exec: async () => ({
        stdout: '',
        stderr:
          'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
        code: 1,
      }),
    });

    expect(host).toBeNull();
    expect(logs.join('\n')).toContain('-v /var/run/docker.sock:/var/run/docker.sock');
    expect(logs.join('\n')).toContain('control of the whole host');
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]).toContain('add this machine as a Server over SSH');
  });

  test('opens the local Docker host when docker info succeeds', async () => {
    const host = await openLocalDockerHost({
      exec: async () => ({ stdout: '', stderr: '', code: 0 }),
    });
    expect(host?.kind).toBe('local');
    await host?.dispose();
  });
});

describe('restore-test archive check', () => {
  test('extracts a tar.gz to a temp dir and compares file/byte counts', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'archive-'));
    const archive = path.join(dir, 'data.tar.gz');
    await writeTarGz(archive, [
      { header: { type: 'directory', name: 'data/' } },
      { header: { type: 'file', name: 'data/a.txt', size: 5 }, body: 'hello' },
      { header: { type: 'file', name: 'data/sub/b.txt', size: 6 }, body: 'world!' },
      { header: { type: 'symlink', name: 'data/link', linkname: 'a.txt' } },
    ]);
    const result = await checkRestoreArchive({
      input: { kind: 'file', path: archive },
      tempParentDir: dir,
    });
    expect(result.extracted).toBe(true);
    expect(result.files).toBe(2);
    expect(result.bytes).toBe(11);
    expect(result.externalSymlinks).toBe(0);
    expect(result.note).toBeNull();
  });

  test('streams a dedup-like input, extracts, and reports read-only mode honestly', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'archive-stream-'));
    const archive = path.join(dir, 'data.tar.gz');
    await writeTarGz(archive, [
      { header: { type: 'file', name: 'one.txt', size: 3 }, body: 'abc' },
    ]);
    const input = {
      kind: 'stream' as const,
      label: 'data.tar.gz',
      open: () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { createReadStream } = require('fs') as typeof import('fs');
        return createReadStream(archive);
      },
    };
    const extracted = await checkRestoreArchive({ input, tempParentDir: dir });
    expect(extracted.extracted).toBe(true);
    expect(extracted.files).toBe(1);
    expect(extracted.bytes).toBe(3);

    const readOnly = await checkRestoreArchive({
      input,
      tempParentDir: dir,
      skipExtract: true,
      skipReason: 'not enough temp space',
    });
    expect(readOnly.extracted).toBe(false);
    expect(readOnly.files).toBe(1);
    expect(readOnly.bytes).toBe(3);
    expect(readOnly.note).toContain('not enough temp space');
  });

  test('rejects a truncated archive during the read/scan pass', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'archive-bad-'));
    const archive = path.join(dir, 'data.tar.gz');
    await writeTarGz(archive, [
      { header: { type: 'file', name: 'one.txt', size: 1000 }, body: 'x'.repeat(1000) },
    ]);
    const bytes = await fs.readFile(archive);
    const truncated = path.join(dir, 'truncated.tar.gz');
    await fs.writeFile(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    await expect(
      checkRestoreArchive({
        input: { kind: 'file', path: truncated },
        tempParentDir: dir,
      })
    ).rejects.toThrow();
  });
});

describe('restore-test SQLite', () => {
  test('restores to a temp file, runs integrity_check and counts tables', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'sqlite-'));
    const dbPath = path.join(dir, 'source.db');
    const { Database } = await import('bun:sqlite');
    const db = new Database(dbPath, { create: true });
    db.run('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.run("INSERT INTO items (name) VALUES ('a'), ('b')");
    db.close();
    const archive = path.join(dir, 'app.sqlite.gz');
    await fs.writeFile(archive, gzipSync(await fs.readFile(dbPath)));
    const result = await testSqliteRestoreArtifact({
      input: { kind: 'file', path: archive },
      tempParentDir: dir,
    });
    expect(result.integrity).toBe('ok');
    expect(result.tables).toBe(1);
    expect(result.bytes).toBeGreaterThan(0);
  });

  test('fails when objects recorded at backup time are missing', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'sqlite-counts-'));
    const { Database } = await import('bun:sqlite');
    const dbPath = path.join(dir, 'source.db');
    const db = new Database(dbPath, { create: true });
    db.run('PRAGMA user_version = 1');
    db.close();
    const archive = path.join(dir, 'app.sqlite.gz');
    await fs.writeFile(archive, gzipSync(await fs.readFile(dbPath)));
    const recorded = { tables: 3, views: 0, routines: 0, triggers: 0, events: 0 };
    const run = (extra: { recorded?: typeof recorded; log?: (line: string) => void }) =>
      testSqliteRestoreArtifact({
        input: { kind: 'file', path: archive },
        tempParentDir: dir,
        ...extra,
      });
    await expect(run({ recorded })).rejects.toThrow('3 of 3 tables');
    // Older runs recorded nothing: only a warning.
    const lines: string[] = [];
    await run({ log: (line) => lines.push(line) });
    expect(lines.join('\n')).toContain('WARNING: the restored database has no tables');
  });

  test('rejects a truncated gzip and a corrupt SQLite file', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'sqlite-bad-'));
    const good = path.join(dir, 'good.sqlite.gz');
    const { Database } = await import('bun:sqlite');
    const dbPath = path.join(dir, 'source.db');
    const db = new Database(dbPath, { create: true });
    db.run('CREATE TABLE t (x INTEGER)');
    db.close();
    const gz = gzipSync(await fs.readFile(dbPath));
    await fs.writeFile(good, gz.subarray(0, Math.floor(gz.length / 2)));
    await expect(
      testSqliteRestoreArtifact({
        input: { kind: 'file', path: good },
        tempParentDir: dir,
      })
    ).rejects.toThrow();

    const corrupt = path.join(dir, 'corrupt.sqlite.gz');
    await fs.writeFile(corrupt, gzipSync(Buffer.from('not a sqlite database')));
    await expect(
      testSqliteRestoreArtifact({
        input: { kind: 'file', path: corrupt },
        tempParentDir: dir,
      })
    ).rejects.toThrow();
  });

  test('gunzipInputToFile decompresses a gz pass', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'gunzip-'));
    const gz = path.join(dir, 'payload.gz');
    await fs.writeFile(gz, gzipSync(Buffer.from('plain text')));
    const out = path.join(dir, 'out');
    expect(await gunzipInputToFile({ kind: 'file', path: gz }, out)).toBe(10);
    expect(await fs.readFile(out, 'utf8')).toBe('plain text');
  });
});

describe('restore-test Git', () => {
  test('extracts a bare mirror and runs git fsck, counting refs', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'git-'));
    const work = path.join(dir, 'work');
    const mirror = path.join(dir, 'mirror.git');
    await fs.mkdir(work);
    const env = gitEnv();
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: work, env });
    await fs.writeFile(path.join(work, 'README.md'), 'hello\n');
    await execFileAsync('git', ['add', 'README.md'], { cwd: work, env });
    await execFileAsync('git', ['commit', '-m', 'initial'], { cwd: work, env });
    await execFileAsync('git', ['clone', '--mirror', work, mirror], { env });
    const archive = path.join(dir, 'mirror.tar.gz');
    await execFileAsync('tar', ['-czf', archive, '-C', dir, 'mirror.git'], { env });
    const result = await testGitRestoreArtifact({
      input: { kind: 'file', path: archive },
      tempParentDir: dir,
    });
    expect(result.fsck).toBe('ok');
    expect(result.refs).toBeGreaterThanOrEqual(1);
    expect(result.files).toBeGreaterThan(0);
  });

  test('fails on a truncated archive', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'git-bad-'));
    const archive = path.join(dir, 'bad.tar.gz');
    await fs.writeFile(archive, gzipSync(Buffer.from('not a tar archive')));
    await expect(
      testGitRestoreArtifact({
        input: { kind: 'file', path: archive },
        tempParentDir: dir,
      })
    ).rejects.toThrow();
  });
});

describe('restore-test path tree', () => {
  test('counts entries/bytes, reads a bounded sample and compares run counts', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'tree-'));
    await fs.mkdir(path.join(dir, 'sub'));
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello');
    await fs.writeFile(path.join(dir, 'sub', 'b.txt'), 'world!');
    await fs.symlink('a.txt', path.join(dir, 'link'));
    // rsync counts its root directory and symlink target bytes in its stats.
    const result = await testLocalPathTree({
      root: dir,
      expectedFileCount: 5,
      expectedTotalSize: 16,
    });
    expect(result.files).toBe(2);
    expect(result.dirs).toBe(1);
    expect(result.symlinks).toBe(1);
    expect(result.bytes).toBe(11);
    expect(result.sampleFiles).toBe(2);
    expect(result.sampleBytes).toBe(11);
    expect(result.comparedRunCounts).toBe(true);

    await expect(
      testLocalPathTree({
        root: dir,
        expectedFileCount: 99,
        expectedTotalSize: 16,
      })
    ).rejects.toThrow(/file count mismatch/);
    await expect(
      testLocalPathTree({
        root: dir,
        expectedFileCount: 5,
        expectedTotalSize: 17,
      })
    ).rejects.toThrow(/size mismatch/);

    // More than recorded (e.g. mirror kept files deleted at the source) is fine.
    const extra = await testLocalPathTree({
      root: dir,
      expectedFileCount: 4,
      expectedTotalSize: 10,
    });
    expect(extra.comparedRunCounts).toBe(true);
    expect(extra.note).toContain(
      'more than the last run recorded; files deleted at the source are kept'
    );
  });
});

describe('restore-test database helpers', () => {
  test('peeks dump headers and detects CREATE TABLE', async () => {
    const dir = await fs.mkdtemp(path.join(root, 'dump-'));
    const dump = path.join(dir, 'db.sql.gz');
    await fs.writeFile(
      dump,
      gzipSync(
        Buffer.from(
          '-- PostgreSQL database dump\n-- Dumped from database version 16.4\nCREATE TABLE public.t (id int);\n'
        )
      )
    );
    const text = await peekDumpText({ kind: 'file', path: dump });
    expect(text).toContain('Dumped from database version 16.4');
    expect(dumpDeclaresTables(text)).toBe(true);
    expect(dumpDeclaresTables('-- empty dump\nSELECT 1;')).toBe(false);
  });

  test('collectPostgresStats counts tables/rows and falls back to estimates', async () => {
    const exact = await collectPostgresStats({
      query: async (sql) => {
        if (sql.includes('information_schema.tables')) {
          return { ok: true, stdout: 'public|a\npublic|b\n' };
        }
        if (sql.includes('pg_class')) return { ok: true, stdout: '999' };
        return { ok: true, stdout: sql.includes('"a"') ? '10' : '20' };
      },
    });
    expect(exact).toEqual({ tables: 2, rows: 30, rowsExact: true });

    const estimated = await collectPostgresStats({
      query: async (sql) => {
        if (sql.includes('information_schema.tables')) {
          return { ok: true, stdout: 'public|a\n' };
        }
        if (sql.includes('count(*)')) return { ok: false, error: 'timeout' };
        return { ok: true, stdout: '123' };
      },
    });
    expect(estimated).toEqual({ tables: 1, rows: 123, rowsExact: false });
  });

  test('collectMysqlStats counts and falls back to information_schema estimates', async () => {
    const exact = await collectMysqlStats({
      engine: 'mysql',
      database: 'app',
      query: async (sql) => {
        if (sql.includes('information_schema.tables')) {
          return { ok: true, stdout: 'one\ntwo\n' };
        }
        return {
          ok: true,
          stdout: sql.includes('`one`') ? '5' : '7',
        };
      },
    });
    expect(exact).toEqual({ tables: 2, rows: 12, rowsExact: true });

    const estimated = await collectMysqlStats({
      engine: 'mariadb',
      database: 'app',
      query: async (sql) => {
        if (sql.includes('table_name')) {
          return { ok: true, stdout: 'one\n' };
        }
        if (sql.includes('COUNT(*)')) return { ok: false, error: 'timeout' };
        return { ok: true, stdout: '42' };
      },
    });
    expect(estimated).toEqual({ tables: 1, rows: 42, rowsExact: false });
  });
});

describe('restore-test cleanup', () => {
  test('removes only containers with the exact instance and run labels and name prefix', async () => {
    const removed: string[] = [];
    const host: RestoreTestDockerHost = {
      kind: 'local',
      label: 'this host',
      display: 'this host',
      dispose: async () => {},
      exec: async (command) => {
        if (command.includes('docker ps')) {
          return { code: 0, stdout: 'aaaaaaaaaaaa\nbbbbbbbbbbbb\ncccccccccccc\ndddddddddddd\n', stderr: '' };
        }
        if (command.includes('docker inspect') && command.includes('aaaaaaaaaaaa')) {
          return {
            code: 0,
            stdout: `inst-1|run-1|/lazybackup-restore-test-1\n`,
            stderr: '',
          };
        }
        if (command.includes('docker inspect') && command.includes('bbbbbbbbbbbb')) {
          return {
            code: 0,
            stdout: `inst-2|run-2|/lazybackup-restore-test-2\n`,
            stderr: '',
          };
        }
        if (command.includes('docker inspect') && command.includes('cccccccccccc')) {
          return {
            code: 0,
            stdout: `inst-1|run-3|/some-other-container\n`,
            stderr: '',
          };
        }
        if (command.includes('docker inspect') && command.includes('dddddddddddd')) {
          return {
            code: 0,
            stdout: `inst-1||/lazybackup-restore-test-4\n`,
            stderr: '',
          };
        }
        if (command.includes('docker rm')) {
          removed.push(command);
          return { code: 0, stdout: 'aaaaaaaaaaaa\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    const count = await cleanupRestoreTestContainers(host, 'inst-1');
    expect(count).toBe(1);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toContain('lazybackup-restore-test-1');
    expect(removed[0]).toContain('rm -fv');
  });

  test('cleanup never removes a container marked active by a running test', async () => {
    const name = 'lazybackup-restore-test-active';
    markRestoreTestContainerActive(name);
    const removed: string[] = [];
    const host: RestoreTestDockerHost = {
      kind: 'local',
      label: 'this host',
      display: 'this host',
      dispose: async () => {},
      exec: async (command) => {
        if (command.includes('docker ps')) {
          return { code: 0, stdout: 'aaaaaaaaaaaa\n', stderr: '' };
        }
        if (command.includes('docker inspect')) {
          return {
            code: 0,
            stdout: `inst-1|run-1|/${name}\n`,
            stderr: '',
          };
        }
        if (command.includes('docker rm')) {
          removed.push(command);
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    };
    try {
      const count = await cleanupRestoreTestContainers(host, 'inst-1');
      expect(count).toBe(0);
      expect(removed).toEqual([]);
    } finally {
      unmarkRestoreTestContainerActive(name);
    }
  });

  test('startup container cleanup runs in the background without blocking', async () => {
    let resolveCleanup: ((removed: number) => void) | null = null;
    const cleanupPromise = new Promise<number>((resolve) => {
      resolveCleanup = resolve;
    });
    const logs: string[] = [];
    const started = Date.now();
    startRestoreTestContainerCleanup({
      cleanup: () => cleanupPromise,
      log: (line) => logs.push(line),
      warn: () => {},
    });
    expect(Date.now() - started).toBeLessThan(100);
    expect(logs).toEqual([]);
    resolveCleanup!(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logs).toEqual(['🧹 Removed 2 stale restore-test container(s)']);
  });

  test('container names always carry the restore-test prefix and a safe suffix', () => {
    expect(restoreTestContainerName('abc/def')).toBe(
      'lazybackup-restore-test-abc-def'
    );
    expect(restoreTestContainerName('')).toBe('lazybackup-restore-test-run');
  });
});
