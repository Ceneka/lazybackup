/**
 * SQLite sources that are missing, empty or live, through the shell script
 * (sqlite3 CLI or its cp fallback) and through Bun's SQLite.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import {
  buildPackSqliteStreamCommand,
  buildRestoreSqliteStreamCommand,
  buildSqliteTestCommand,
  packDatabaseDumpLocal,
  snapshotSqliteLocal,
  type DatabaseConnection,
} from './index';
import { parseObjectCounts } from './object-counts';

const hasSqlite3 = spawnSync('sqlite3', ['-version']).status === 0;
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-source-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const sh = (script: string, input?: Buffer) => spawnSync('sh', ['-c', script], { input });
const sqlite = (database: string): DatabaseConnection => ({
  engine: 'sqlite',
  client: 'native',
  user: 'sqlite',
  database,
});

async function openDump(gz: Buffer): Promise<Database> {
  const file = path.join(dir, `restored-${Math.random().toString(36).slice(2)}.db`);
  await fs.writeFile(file, gunzipSync(gz));
  return new Database(file);
}

describe('a missing or empty SQLite source', () => {
  test('fails in every path and is never created', async () => {
    const missing = path.join(dir, 'gone.db');
    const pack = sh(buildPackSqliteStreamCommand(missing));
    expect(pack.status).not.toBe(0);
    expect(pack.stdout.length).toBe(0);
    expect(String(pack.stderr)).toContain('SQLite database not found');
    const check = sh(buildSqliteTestCommand(missing));
    expect(check.status).not.toBe(0);
    await expect(snapshotSqliteLocal(missing, path.join(dir, 'snap.db'))).rejects.toThrow(
      'SQLite database not found'
    );
    await expect(
      packDatabaseDumpLocal(sqlite(missing), { outputPath: path.join(dir, 'out.sqlite.gz') })
    ).rejects.toThrow('SQLite database not found');
    expect(await fs.readdir(dir)).not.toContain('gone.db');
  });

  test('a zero-length file and a folder fail', async () => {
    const empty = path.join(dir, 'empty.db');
    await fs.writeFile(empty, '');
    for (const [source, message] of [
      [empty, 'is empty (0 bytes)'],
      [dir, 'not a regular file'],
    ] as const) {
      const pack = sh(buildPackSqliteStreamCommand(source));
      expect(pack.status).not.toBe(0);
      expect(String(pack.stderr)).toContain(message);
      expect(sh(buildSqliteTestCommand(source)).status).not.toBe(0);
      await expect(
        packDatabaseDumpLocal(sqlite(source), { outputPath: path.join(dir, 'out.sqlite.gz') })
      ).rejects.toThrow(message);
    }
    expect((await fs.stat(empty)).size).toBe(0);
  });

  test('an unopenable file does not turn into an empty backup', async () => {
    const text = path.join(dir, 'text.db');
    await fs.writeFile(text, 'this is not a database file, it only has the name of one');
    await expect(snapshotSqliteLocal(text, path.join(dir, 'snap.db'))).rejects.toThrow();
    if (hasSqlite3) expect(sh(buildPackSqliteStreamCommand(text)).status).not.toBe(0);
  });
});

describe('a live SQLite source', () => {
  test('Bun snapshot reads rows that are only in the WAL and records the counts', async () => {
    const source = path.join(dir, 'live.db');
    const db = new Database(source, { create: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA wal_autocheckpoint = 0');
    db.run('CREATE TABLE t (x INTEGER)');
    db.run('CREATE VIEW v AS SELECT x FROM t');
    db.run('INSERT INTO t VALUES (4), (5)');
    try {
      const snapshot = path.join(dir, 'snap.db');
      const result = await snapshotSqliteLocal(source, snapshot);
      expect(parseObjectCounts(result.stderr)).toEqual({
        tables: 1,
        views: 1,
        routines: 0,
        triggers: 0,
        events: 0,
      });
      const copy = new Database(snapshot);
      expect(copy.query('SELECT sum(x) AS s FROM t').get()).toEqual({ s: 9 });
      copy.close();
    } finally {
      db.close();
    }
  });

  test.skipIf(!hasSqlite3)('sqlite3 script: open writer, WAL kept, odd file name', async () => {
    const source = path.join(dir, "it's 100%#1?.db");
    const db = new Database(source, { create: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA wal_autocheckpoint = 0');
    db.run('PRAGMA user_version = 12');
    db.run('CREATE TABLE t (x INTEGER)');
    db.run('INSERT INTO t VALUES (4), (5)');
    try {
      const pack = sh(buildPackSqliteStreamCommand(source));
      expect(String(pack.stderr)).toContain('tables=1');
      expect(pack.status).toBe(0);
      const copy = await openDump(pack.stdout);
      expect(copy.query('SELECT sum(x) AS s FROM t').get()).toEqual({ s: 9 });
      expect(copy.query('PRAGMA user_version').get()).toEqual({ user_version: 12 });
      expect(copy.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
      copy.close();
    } finally {
      db.close();
    }
  });

  test.skipIf(!hasSqlite3)('sqlite3 script does not use the endless .backup for WAL', async () => {
    // .backup restarts on every commit of another process; VACUUM INTO does not.
    const source = path.join(dir, 'busy.db');
    const db = new Database(source, { create: true });
    db.run('PRAGMA journal_mode = WAL');
    db.run('CREATE TABLE t (x INTEGER)');
    db.close();
    const log = path.join(dir, 'calls');
    const real = String(spawnSync('sh', ['-c', 'command -v sqlite3']).stdout).trim();
    const pack = sh(
      `sqlite3() { printf '%s\\n' "$*" >> '${log}'; '${real}' "$@"; }\n${buildPackSqliteStreamCommand(source)}`
    );
    expect(pack.status).toBe(0);
    const calls = await fs.readFile(log, 'utf8');
    expect(calls).toContain('VACUUM INTO');
    expect(calls).not.toContain('.backup');
  });
});

describe('restoring over an existing SQLite file', () => {
  const archive = gzipSync(Buffer.from('new database'));

  test('keeps the mode of the file it replaces', async () => {
    const target = path.join(dir, 'app.db');
    await fs.writeFile(target, 'old');
    await fs.chmod(target, 0o664);
    expect(sh(buildRestoreSqliteStreamCommand(target), archive).status).toBe(0);
    expect(await fs.readFile(target, 'utf8')).toBe('new database');
    expect((await fs.stat(target)).mode & 0o777).toBe(0o664);
  });

  test.skipIf(process.getuid?.() !== 0)('keeps the owner when it runs as root', async () => {
    const target = path.join(dir, 'app.db');
    await fs.writeFile(target, 'old');
    await fs.chown(target, 1234, 2345);
    expect(sh(buildRestoreSqliteStreamCommand(target), archive).status).toBe(0);
    const stat = await fs.stat(target);
    expect([stat.uid, stat.gid]).toEqual([1234, 2345]);
  });

  test('writes through a symbolic link and removes the sidecars of the real file', async () => {
    const real = path.join(dir, 'data', 'real.db');
    await fs.mkdir(path.dirname(real));
    await fs.writeFile(real, 'old');
    await fs.writeFile(`${real}-wal`, 'stale');
    const link = path.join(dir, 'link.db');
    await fs.symlink('data/real.db', link);
    expect(sh(buildRestoreSqliteStreamCommand(link), archive).status).toBe(0);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(real, 'utf8')).toBe('new database');
    expect((await fs.readdir(path.dirname(real))).sort()).toEqual(['real.db']);
  });
});
