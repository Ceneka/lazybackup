import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { execFile, execFileSync, spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import type { RestoreArtifactInput } from '@/lib/backup/restore-input';
import { promisify } from 'util';
import { gunzipSync, gzipSync } from 'zlib';
import {
  archiveFileNameForDatabase,
  buildClientQueryCommand,
  buildDatabaseTestCommand,
  buildDumpArgv,
  buildDumpArgs,
  buildDumpToGzipWithStatus,
  buildDumpToStdoutWithStatus,
  buildMysqlEventsProbeArgv,
  buildMysqlEventsProbeCommand,
  buildMysqlEventsProbeQuery,
  buildPackDatabaseCommand,
  buildPackDatabaseStreamCommand,
  buildPackSqliteCommand,
  buildPackSqliteStreamCommand,
  buildRestoreDatabaseLoadCommand,
  buildRestoreDatabaseStreamCommand,
  buildRestoreSqliteCommand,
  buildRestoreSqliteStreamCommand,
  buildSqliteVacuumIntoStatement,
  databaseArtifactEngine,
  defaultPortForEngine,
  packDatabaseDumpLocal,
  packDatabaseDumpRemote,
  packSqliteSnapshotLocal,
  probeMysqlEventsLocal,
  probeMysqlEventsRemote,
  restoreDatabaseLocal,
  snapshotSqliteLocal,
  testDatabaseConnectionLocal,
  type DatabaseConnection,
  passwordFileContents,
} from './index';
import type {
  StreamChildProcess,
  StreamSpawn,
} from '@/lib/ssh/stream-command';

const basePostgres: DatabaseConnection = {
  engine: 'postgres',
  client: 'native',
  host: '127.0.0.1',
  port: 5432,
  user: 'app',
  password: "s'ecret",
  database: 'appdb',
};

const baseMysql: DatabaseConnection = {
  engine: 'mysql',
  client: 'native',
  host: 'db.internal',
  user: 'root',
  password: 'pw',
  database: 'shop',
};

describe('database command builders', () => {
  test('default ports', () => {
    expect(defaultPortForEngine('postgres')).toBe(5432);
    expect(defaultPortForEngine('mysql')).toBe(3306);
    expect(defaultPortForEngine('mariadb')).toBe(3306);
  });

  test('archive file name', () => {
    expect(archiveFileNameForDatabase('appdb')).toBe('appdb.sql.gz');
    expect(archiveFileNameForDatabase('/var/lib/app/data.db', 'sqlite')).toBe(
      'data.sqlite.gz'
    );
  });

  test('databaseArtifactEngine recognizes dedup manifests', () => {
    expect(databaseArtifactEngine('/backups/app.sql.gz.chunks.json')).toBe('server');
    expect(databaseArtifactEngine('/backups/app.sqlite.gz.chunks.json')).toBe('sqlite');
    expect(databaseArtifactEngine('s3://bucket/app.sql.gz.age.chunks.json')).toBe('server');
    expect(databaseArtifactEngine('/backups/tree')).toBeNull();
  });

  test('native postgres dump args include quoting and flags', () => {
    const args = buildDumpArgs(basePostgres);
    expect(args).toContain('pg_dump');
    expect(args).toContain("-d 'appdb'");
    expect(args).toContain('--no-owner --no-acl --clean --if-exists');
    const argv = buildDumpArgv(basePostgres);
    expect(argv).toContain('--clean');
    expect(argv).toContain('--if-exists');
  });

  test('native mysql dump does not get postgres-only clean flags', () => {
    expect(buildDumpArgs(baseMysql)).not.toContain('--clean');
    expect(buildDumpArgv(baseMysql)).not.toContain('--clean');
  });

  test('native mysql dump uses mysqldump and single-transaction', () => {
    const args = buildDumpArgs(baseMysql);
    expect(args).toContain('mysqldump');
    expect(args).toContain('--single-transaction');
    expect(args).toContain("'shop'");
    // No --events unless the SHOW EVENTS probe succeeded.
    expect(args).not.toContain('--events');
    expect(buildDumpArgv(baseMysql)).not.toContain('--events');
  });

  test('mysql/mariadb dump adds --events only when includeEvents is set', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      const conn = { ...baseMysql, engine };
      expect(buildDumpArgs(conn, { includeEvents: true })).toContain('--events');
      expect(buildDumpArgv(conn, { includeEvents: true })).toContain('--events');
      expect(buildDumpArgs(conn, { includeEvents: false })).not.toContain('--events');
      const cmd = buildPackDatabaseCommand(conn, '/tmp/shop.sql.gz', {
        passwordFile: '/tmp/pw',
        includeEvents: true,
      });
      expect(cmd).toContain('--events');
    }
  });

  test('events probe command uses the same client, database and no password argv', () => {
    expect(buildMysqlEventsProbeQuery('shop')).toBe('SHOW EVENTS FROM `shop`');
    expect(buildMysqlEventsProbeArgv(baseMysql)).toContain('SHOW EVENTS FROM `shop`');
    expect(buildMysqlEventsProbeArgv(baseMysql).join(' ')).not.toContain('pw');
    const remote = buildMysqlEventsProbeCommand(baseMysql, { passwordFile: '/tmp/pw' });
    expect(remote).toContain('mysql --defaults-extra-file=\'/tmp/pw\'');
    expect(remote).toContain('SHOW EVENTS FROM');
    expect(remote).not.toContain(' password');
    expect(remote).not.toContain('pw ');

    const docker = buildMysqlEventsProbeCommand(
      { ...baseMysql, client: 'docker', container: 'mysql_1' },
      { passwordFile: '/tmp/pw' }
    );
    expect(docker).toContain(`MYSQL_PWD="$(cat '/tmp/pw')"`);
    expect(docker).toContain('docker exec -e MYSQL_PWD');
    expect(docker).toContain("'mysql_1'");
    expect(docker).toContain('SHOW EVENTS FROM');
    expect(docker).not.toContain('pw=');
  });

  test('mariadb uses mariadb-dump binary', () => {
    const args = buildDumpArgs({ ...baseMysql, engine: 'mariadb' });
    expect(args).toContain('mariadb-dump');
  });

  test('a failed dump stage fails the pipeline even though gzip succeeds', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dump-status-'));
    try {
      const out = path.join(dir, 'out.sql.gz');
      await expect(
        execFileAsync('sh', ['-c', buildDumpToGzipWithStatus('exit 3', out)])
      ).rejects.toThrow();

      await execFileAsync('sh', [
        '-c',
        buildDumpToGzipWithStatus("printf 'dump-ok'", out),
      ]);
      expect(gunzipSync(await fs.readFile(out)).toString()).toBe('dump-ok');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('pack command redirects gzip to file and does not embed the password', () => {
    const cmd = buildPackDatabaseCommand(basePostgres, '/tmp/lazybackup-db-x/appdb.sql.gz', {
      passwordFile: '/tmp/pw',
    });
    expect(cmd).toContain('gzip >');
    expect(cmd).toContain('/tmp/lazybackup-db-x/appdb.sql.gz');
    expect(cmd).toContain("PGPASSFILE='/tmp/pw'");
    expect(cmd).toContain('pg_dump');
    expect(cmd).not.toContain('PGPASSWORD=');
    expect(cmd).not.toContain("s'ecret");
  });

  test('docker pack uses docker exec and host gzip redirect', () => {
    const cmd = buildPackDatabaseCommand(
      {
        ...basePostgres,
        client: 'docker',
        container: 'postgres_1',
      },
      '/tmp/out/appdb.sql.gz',
      { passwordFile: '/tmp/pw' }
    );
    expect(cmd).toContain('docker exec');
    expect(cmd).toContain("'postgres_1'");
    expect(cmd).toContain("-h '127.0.0.1'");
    expect(cmd).toContain('gzip >');
    expect(cmd).toContain('$(cat');
    expect(cmd).not.toContain("s'ecret");
    // Password reaches docker via its environment, never its argv (`ps` visible).
    expect(cmd).toContain(`PGPASSWORD="$(cat '/tmp/pw')" docker exec`);
    expect(cmd).toContain('-e PGPASSWORD ');
    expect(cmd).not.toContain('-e PGPASSWORD=');
  });

  test('docker pack honors a custom host inside the container', () => {
    const cmd = buildPackDatabaseCommand(
      {
        ...basePostgres,
        client: 'docker',
        container: 'dump-tools',
        host: '10.8.0.12',
      },
      '/tmp/out/appdb.sql.gz'
    );
    expect(cmd).toContain('docker exec');
    expect(cmd).toContain("'dump-tools'");
    expect(cmd).toContain("-h '10.8.0.12'");
    expect(cmd).not.toContain("-h '127.0.0.1'");
  });

  test('local load command reads plain SQL on stdin and stops at the first error', () => {
    const cmd = buildRestoreDatabaseLoadCommand(basePostgres);
    expect(cmd).toContain('psql');
    expect(cmd).toContain('ON_ERROR_STOP=1');
    // The stream decides when to commit; psql would commit on a cut input.
    expect(cmd).not.toContain('--single-transaction');
    expect(cmd).not.toContain('sed ');
  });

  test('docker restore uses docker exec -i', () => {
    const cmd = buildRestoreDatabaseLoadCommand(
      {
        ...baseMysql,
        client: 'docker',
        container: 'mysql',
      },
      { passwordFile: '/tmp/pw' }
    );
    expect(cmd).toContain('docker exec -i');
    expect(cmd).toContain('mysql');
    expect(cmd).toContain("-h 'db.internal'");
    expect(cmd).toContain('$(cat');
    expect(cmd).not.toContain('-e MYSQL_PWD=pw');
    expect(cmd).toContain(`MYSQL_PWD="$(cat '/tmp/pw')" docker exec -i`);
    expect(cmd).toContain('-e MYSQL_PWD ');
    expect(cmd).not.toContain('-e MYSQL_PWD=');
  });

  test('docker password stays out of docker exec argv in every command', () => {
    const conn: DatabaseConnection = {
      engine: 'postgres',
      client: 'docker',
      container: 'postgres_1',
      host: '127.0.0.1',
      port: 5432,
      user: 'app',
      password: 'P@ss with spaces',
      database: 'appdb',
    };
    const commands = [
      buildPackDatabaseCommand(conn, '/tmp/out/appdb.sql.gz', { passwordFile: '/tmp/pw' }),
      buildRestoreDatabaseLoadCommand(conn, { passwordFile: '/tmp/pw' }),
      buildDatabaseTestCommand(conn, { passwordFile: '/tmp/pw' }),
    ];
    for (const cmd of commands) {
      expect(cmd).not.toContain('P@ss with spaces');
      expect(cmd).not.toContain(conn.password!);
      expect(cmd).toContain('-e PGPASSWORD ');
      expect(cmd).not.toContain('-e PGPASSWORD=');
    }
  });

  test('test command runs SELECT 1', () => {
    const cmd = buildDatabaseTestCommand(basePostgres);
    expect(cmd).toContain('SELECT 1');
    expect(cmd).toContain('psql');
  });

  test('rejects invalid database names in pack', () => {
    expect(() =>
      buildPackDatabaseCommand({ ...basePostgres, database: '../evil' }, '/tmp/x.sql.gz')
    ).toThrow();
  });
});

describe('streaming database dumps', () => {
  test('postgres dump writes gzip to stdout and keeps the dump exit status', () => {
    const cmd = buildPackDatabaseStreamCommand(basePostgres, { passwordFile: '/tmp/pw' });
    expect(cmd).toContain('} | gzip; gz=$?');
    expect(cmd).not.toMatch(/gzip\s*>/);
    expect(cmd).toContain('echo $? > "$status"');
    expect(cmd).toContain('[ "$ec" -eq 0 ] && [ "$gz" -eq 0 ]');
    expect(cmd).toContain("PGPASSFILE='/tmp/pw'");
    expect(cmd).toContain('pg_dump');
    expect(cmd).not.toContain("s'ecret");
  });

  test('the password file lets new MariaDB clients talk to a server with its own certificate', () => {
    const contents = passwordFileContents({ ...baseMysql, engine: 'mysql', client: 'native' });
    // Oracle's client would refuse the option, so it must stay in MariaDB's own group.
    expect(contents).toMatch(/^\[client\]\npassword=".*"\n\[client-mariadb\]\nssl-verify-server-cert=0\n$/);
  });

  test('mysql/mariadb stream uses the defaults-extra-file and no archive path', () => {
    for (const engine of ['mysql', 'mariadb'] as const) {
      const cmd = buildPackDatabaseStreamCommand(
        { ...baseMysql, engine },
        { passwordFile: '/tmp/pw' }
      );
      expect(cmd).toContain(`--defaults-extra-file='/tmp/pw'`);
      expect(cmd).toContain('} | gzip; gz=$?');
      expect(cmd).not.toContain('lazybackup-db-');
      expect(cmd).not.toContain('.sql.gz');
    }
  });

  test('docker exec dump streams stdout with the password out of argv', () => {
    const cmd = buildPackDatabaseStreamCommand(
      { ...basePostgres, client: 'docker', container: 'postgres_1' },
      { passwordFile: '/tmp/pw' }
    );
    expect(cmd).toContain('docker exec');
    expect(cmd).toContain(`PGPASSWORD="$(cat '/tmp/pw')" docker exec`);
    expect(cmd).toContain('-e PGPASSWORD ');
    expect(cmd).not.toContain('-e PGPASSWORD=');
    expect(cmd).toContain('} | gzip; gz=$?');
  });

  test('sqlite stream keeps only the snapshot temp on the source', () => {
    const cmd = buildPackSqliteStreamCommand('/var/lib/app/data.db');
    expect(cmd).toContain('gzip -c "$tmp"');
    expect(cmd).toContain('rm -f "$tmp"');
    expect(cmd).toContain('exit $ec');
    expect(cmd).not.toContain('.sqlite.gz');
    expect(cmd).not.toMatch(/gzip -c "\$tmp"\s*>/);
  });

  test('a failed dump stage fails the stdout pipeline even though gzip succeeds', () => {
    const ok = execFileSync('sh', ['-c', buildDumpToStdoutWithStatus("printf 'dump-ok'")]);
    expect(gunzipSync(ok).toString()).toBe('dump-ok');

    expect(() =>
      execFileSync('sh', ['-c', buildDumpToStdoutWithStatus('exit 3')], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    ).toThrow();
  });
});

describe('streaming database restores', () => {
  test('postgres/mysql restore reads gzip from stdin and checks both stages', () => {
    const pg = buildRestoreDatabaseStreamCommand(basePostgres);
    expect(pg).toContain('gzip -dc; echo $? > "$status"');
    expect(pg).not.toMatch(/gzip -dc \S/);
    expect(pg).toContain('client=$?');
    expect(pg).toContain('[ "$gz" -eq 0 ] && [ "$client" -eq 0 ]');
    expect(pg).toContain('ON_ERROR_STOP=1');
    // COMMIT is the last statement of the stream, never psql's own decision.
    expect(pg).not.toContain('--single-transaction');

    const mysql = buildRestoreDatabaseStreamCommand(baseMysql);
    expect(mysql).toContain('gzip -dc; echo $? > "$status"');
    expect(mysql).toMatch(/\} \| mysql /);
    expect(mysql).not.toContain('sed ');
    expect(mysql).toContain('[ "$gz" -eq 0 ] && [ "$client" -eq 0 ]');
  });

  test('docker client restore keeps stdin attached and the password file out of argv', () => {
    const cmd = buildRestoreDatabaseStreamCommand(
      { ...baseMysql, client: 'docker', container: 'mysql' },
      { passwordFile: '/tmp/pw' }
    );
    expect(cmd).toContain('docker exec -i');
    expect(cmd).toContain(`MYSQL_PWD="$(cat '/tmp/pw')" docker exec -i`);
    expect(cmd).not.toContain('-e MYSQL_PWD=');
    expect(cmd).toContain('[ "$gz" -eq 0 ] && [ "$client" -eq 0 ]');
  });

  test('sqlite restore streams stdin through a temp file next to the target', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-stream-restore-'));
    const db = path.join(dir, 'app.db');
    const precious = 'PRECIOUS-LIVE-DATA';
    try {
      await fs.writeFile(db, precious);
      await fs.writeFile(`${db}-wal`, 'stale wal');

      const ok = execFileSync('sh', ['-c', buildRestoreSqliteStreamCommand(db)], {
        input: gzipSync(Buffer.from('new database')),
      });
      expect(ok.length).toBe(0);
      expect(await fs.readFile(db, 'utf8')).toBe('new database');
      expect(await fs.stat(`${db}-wal`).catch(() => null)).toBeNull();

      // A truncated stream must fail the command without touching the live file.
      const full = gzipSync(Buffer.from('replacement'.repeat(500)));
      const truncated = full.subarray(0, Math.floor(full.length * 0.6));
      await fs.writeFile(db, precious);
      const bad = await runShellWithInput(buildRestoreSqliteStreamCommand(db), truncated);
      expect(bad.code).not.toBe(0);
      expect(await fs.readFile(db, 'utf8')).toBe(precious);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

/** Run a shell command with a Buffer on stdin (execFileAsync has no input option). */
function runShellWithInput(
  command: string,
  input: Buffer
): { code: number | null; stdout: string; stderr: string } {
  const result = spawnSync('sh', ['-c', command], { input });
  return {
    code: result.status,
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

/**
 * Run a generated SQLite script with extra tools hidden from `command -v`.
 * The script prepends the standard system PATH (for minimal SSH sessions), so
 * shadowing `command` is the only way to emulate a server without sqlite3 or
 * python3 deterministically on hosts that do have them installed.
 */
function runSqliteScript(
  script: string,
  hidden: string[],
  tmpDir: string,
  prefix = ''
): { status: number | null; stdout: Buffer; stderr: string } {
  const hiddenPattern = hidden.map((tool) => `-v:${tool}`).join('|');
  const wrapped = `${prefix}
command() {
  case "$1:$2" in
    ${hiddenPattern}) return 1 ;;
    -v:*) return 0 ;;
    *) return 127 ;;
  esac
}
${script}
`;
  const result = spawnSync('sh', ['-c', wrapped], {
    env: { ...process.env, TMPDIR: tmpDir },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr.toString(),
  };
}

const hasPython3Sqlite =
  spawnSync('python3', ['-c', 'import sqlite3']).status === 0;

describe('sqlite snapshot without the sqlite3 CLI', () => {
  test('VACUUM INTO statement escapes single quotes', () => {
    expect(buildSqliteVacuumIntoStatement("/tmp/it's.db")).toBe(
      "VACUUM INTO '/tmp/it''s.db'"
    );
    expect(() => buildSqliteVacuumIntoStatement('  ')).toThrow();
  });

  test('bun:sqlite snapshot produces a readable gzip that includes WAL data', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-snap-'));
    const dbPath = path.join(dir, 'live.db');
    const archive = path.join(dir, 'snap.sqlite.gz');
    try {
      const db = new Database(dbPath, { create: true });
      db.run('PRAGMA journal_mode = WAL');
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (1), (2)');
      db.close();

      const result = await packSqliteSnapshotLocal(dbPath, archive);
      expect(result.code).toBe(0);

      const restored = path.join(dir, 'restored.db');
      await fs.writeFile(restored, gunzipSync(await fs.readFile(archive)));
      const check = new Database(restored, { readonly: true });
      const row = check.query('SELECT SUM(x) AS s FROM t').get() as { s: number };
      check.close();
      expect(row.s).toBe(3);

      const mode = (await fs.stat(archive)).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('snapshotSqliteLocal includes commits still in the live WAL', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-wal-'));
    const dbPath = path.join(dir, 'live.db');
    const snapshot = path.join(dir, 'snapshot.db');
    try {
      const db = new Database(dbPath, { create: true });
      db.run('PRAGMA journal_mode = WAL');
      db.run('PRAGMA wal_autocheckpoint = 0');
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (4), (5)');
      // Keep the writer open so the rows are only in the WAL, not the main
      // file; a plain copyFile here used to lose them.
      try {
        const result = await snapshotSqliteLocal(dbPath, snapshot);
        expect(result.code).toBe(0);
        const check = new Database(snapshot, { readonly: true });
        const row = check.query('SELECT SUM(x) AS s FROM t').get() as { s: number };
        check.close();
        expect(row.s).toBe(9);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasPython3Sqlite)(
    'generated shell script uses python3 for a WAL database without sqlite3',
    async () => {
      const { Database } = await import('bun:sqlite');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-pyw-'));
      const dbPath = path.join(dir, 'app.db');
      try {
        const db = new Database(dbPath, { create: true });
        try {
          db.run('PRAGMA journal_mode = WAL');
          db.run('PRAGMA wal_autocheckpoint = 0');
          db.run('CREATE TABLE t (x INTEGER)');
          db.run('INSERT INTO t VALUES (41), (42)');
          // Keep the writer open: the rows are only in the -wal file.
          expect((await fs.stat(`${dbPath}-wal`)).size).toBeGreaterThan(0);
          const result = runSqliteScript(
            buildPackSqliteStreamCommand(dbPath),
            ['sqlite3'],
            dir
          );
          expect(result.status).toBe(0);
          expect(result.stderr).toContain('Database objects at backup: tables=1');
          expect(result.stderr).not.toContain('no tables');
          const restored = path.join(dir, 'restored.db');
          await fs.writeFile(restored, gunzipSync(result.stdout));
          const check = new Database(restored, { readonly: true });
          const row = check.query('SELECT SUM(x) AS s FROM t').get() as { s: number };
          check.close();
          expect(row.s).toBe(83);
        } finally {
          db.close();
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!hasPython3Sqlite)(
    'generated shell script warns when the python3 snapshot has no tables',
    async () => {
      const { Database } = await import('bun:sqlite');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-pynt-'));
      const dbPath = path.join(dir, 'empty.db');
      try {
        const db = new Database(dbPath, { create: true });
        db.run('PRAGMA user_version = 1');
        db.close();
        const result = runSqliteScript(
          buildPackSqliteStreamCommand(dbPath),
          ['sqlite3'],
          dir
        );
        expect(result.status).toBe(0);
        expect(result.stderr).toContain(
          'Database objects at backup: tables=0 views=0 routines=0 triggers=0 events=0'
        );
        expect(result.stderr).toContain(
          'WARNING: the SQLite database has no tables; this backup holds no data.'
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  );

  test('generated shell script fails on a WAL database without sqlite3 or python3 and writes no archive', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-nowal-'));
    const dbPath = path.join(dir, 'app.db');
    const archive = path.join(dir, 'app.sqlite.gz');
    try {
      const db = new Database(dbPath, { create: true });
      try {
        db.run('PRAGMA journal_mode = WAL');
        db.run('PRAGMA wal_autocheckpoint = 0');
        db.run('CREATE TABLE t (x INTEGER)');
        db.run('INSERT INTO t VALUES (1)');
        expect((await fs.stat(`${dbPath}-wal`)).size).toBeGreaterThan(0);
        const result = runSqliteScript(
          buildPackSqliteCommand(dbPath, archive),
          ['sqlite3', 'python3'],
          dir
        );
        expect(result.status).not.toBe(0);
        expect(result.stdout.length).toBe(0);
        expect(await fs.stat(archive).catch(() => null)).toBeNull();
        expect(result.stderr).toContain(`${dbPath}-wal`);
        expect(result.stderr).toMatch(/plain copy of .* would lose it/);
        expect(result.stderr).toMatch(/Install sqlite3 or python3/);
      } finally {
        db.close();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('generated shell script refuses a non-empty rollback journal without sqlite3 or python3', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-journal-'));
    const dbPath = path.join(dir, 'app.db');
    const journal = `${dbPath}-journal`;
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (1)');
      db.close();
      await fs.writeFile(journal, 'pending journal data');
      const result = runSqliteScript(
        buildPackSqliteStreamCommand(dbPath),
        ['sqlite3', 'python3'],
        dir
      );
      expect(result.status).not.toBe(0);
      expect(result.stdout.length).toBe(0);
      expect(result.stderr).toContain(journal);
      expect(result.stderr).toMatch(/Install sqlite3 or python3/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('generated shell script keeps the warned cp fallback for a quiet database', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-cp-'));
    const dbPath = path.join(dir, 'app.db');
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (9)');
      db.close();
      const result = runSqliteScript(
        buildPackSqliteStreamCommand(dbPath),
        ['sqlite3', 'python3'],
        dir
      );
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('falling back to cp');
      const restored = path.join(dir, 'restored.db');
      await fs.writeFile(restored, gunzipSync(result.stdout));
      const check = new Database(restored, { readonly: true });
      const row = check.query('SELECT x FROM t').get() as { x: number };
      check.close();
      expect(row.x).toBe(9);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('generated shell script fails the cp fallback when the database changes during the copy', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-cprace-'));
    const dbPath = path.join(dir, 'app.db');
    const archive = path.join(dir, 'app.sqlite.gz');
    const realCp = spawnSync('sh', ['-c', 'command -v cp'], { encoding: 'utf8' })
      .stdout.trim();
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (1)');
      db.close();
      const mutateAfterCopy = `cp() {\n  ${JSON.stringify(realCp)} "$@" || return $?\n  printf x >> ${JSON.stringify(dbPath)}\n}\n`;
      const result = runSqliteScript(
        buildPackSqliteCommand(dbPath, archive),
        ['sqlite3', 'python3'],
        dir,
        mutateAfterCopy
      );
      expect(result.status).not.toBe(0);
      expect(await fs.stat(archive).catch(() => null)).toBeNull();
      expect(result.stderr).toMatch(/changed while it was being copied/);
      expect(result.stderr).toMatch(/Install sqlite3 or python3/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('generated shell script fails the cp fallback when a WAL appears during the copy', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-cpwal-'));
    const dbPath = path.join(dir, 'app.db');
    const archive = path.join(dir, 'app.sqlite.gz');
    const realCp = spawnSync('sh', ['-c', 'command -v cp'], { encoding: 'utf8' })
      .stdout.trim();
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (1)');
      db.close();
      const writeWalAfterCopy = `cp() {\n  ${JSON.stringify(realCp)} "$@" || return $?\n  printf wal > ${JSON.stringify(`${dbPath}-wal`)}\n}\n`;
      const result = runSqliteScript(
        buildPackSqliteCommand(dbPath, archive),
        ['sqlite3', 'python3'],
        dir,
        writeWalAfterCopy
      );
      expect(result.status).not.toBe(0);
      expect(await fs.stat(archive).catch(() => null)).toBeNull();
      expect(result.stderr).toMatch(/WAL or journal file appeared/);
      expect(result.stderr).toMatch(/Install sqlite3 or python3/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('packDatabaseDumpLocal restores a consistent sqlite archive', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-pack-'));
    const dbPath = path.join(dir, 'live.db');
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (7)');
      db.close();

      const packed = await packDatabaseDumpLocal({
        engine: 'sqlite',
        client: 'native',
        user: 'sqlite',
        database: dbPath,
      });
      const restored = path.join(dir, 'restored.db');
      await fs.writeFile(restored, gunzipSync(await fs.readFile(packed.archivePath)));
      const check = new Database(restored, { readonly: true });
      const row = check.query('SELECT x FROM t').get() as { x: number };
      check.close();
      expect(row.x).toBe(7);
      if (packed.tmpDir) await fs.rm(packed.tmpDir, { recursive: true, force: true });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

const baseSqlite: DatabaseConnection = {
  engine: 'sqlite',
  client: 'native',
  user: 'sqlite',
  database: '/var/lib/app/data.db',
};

describe('databaseArtifactEngine', () => {
  test('recognizes SQL and SQLite dump names, including age and S3 paths', () => {
    expect(databaseArtifactEngine('/backups/app/app.sql.gz')).toBe('server');
    expect(databaseArtifactEngine('/backups/app/app.sql.gz.age')).toBe('server');
    expect(databaseArtifactEngine('s3://bucket/base/app.sql.gz.age')).toBe('server');
    expect(databaseArtifactEngine('/backups/app/data.sqlite.gz')).toBe('sqlite');
    expect(databaseArtifactEngine('/backups/app/data.sqlite.gz.age')).toBe('sqlite');
    expect(databaseArtifactEngine('/backups/app/vol.tar.gz')).toBeNull();
  });
});

describe('sqlite dump engine', () => {
  test('pack uses sqlite3 .backup or cp then gzip', () => {
    const cmd = buildPackSqliteCommand('/var/lib/app/data.db', '/tmp/out/data.sqlite.gz');
    expect(cmd).toContain('sqlite3');
    expect(cmd).toContain('.backup');
    expect(cmd).toContain('gzip -c');
    expect(cmd).toContain('/var/lib/app/data.db');
    expect(cmd).toContain('/tmp/out/data.sqlite.gz');
    expect(buildPackDatabaseCommand(baseSqlite, '/tmp/out/data.sqlite.gz')).toContain(
      'sqlite3'
    );
  });

  test('restore gunzips onto the file path', () => {
    const cmd = buildRestoreSqliteCommand('/var/lib/app/data.db', '/tmp/data.sqlite.gz');
    expect(cmd).toContain('gzip -dc');
    expect(cmd).toContain('/var/lib/app/data.db');
    expect(buildRestoreDatabaseStreamCommand(baseSqlite)).toContain(
      'gzip -dc'
    );
  });

  test('restore removes WAL/journal sidecars from the replaced database', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-sqlite-restore-'));
    try {
      const db = path.join(dir, 'app.db');
      const archive = path.join(dir, 'app.sqlite.gz');
      await fs.writeFile(db, 'old database');
      await fs.writeFile(`${db}-wal`, 'stale wal');
      await fs.writeFile(`${db}-shm`, 'stale shm');
      await fs.writeFile(`${db}-journal`, 'stale journal');
      await fs.writeFile(archive, gzipSync(Buffer.from('new database')));

      await execFileAsync('sh', ['-c', buildRestoreSqliteCommand(db, archive)]);

      expect(await fs.readFile(db, 'utf8')).toBe('new database');
      for (const suffix of ['-wal', '-shm', '-journal']) {
        expect(await fs.stat(`${db}${suffix}`).catch(() => null)).toBeNull();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('test checks the file and reads it without creating it', () => {
    const cmd = buildDatabaseTestCommand(baseSqlite);
    expect(cmd).toContain('[ ! -r "$db" ]');
    expect(cmd).toContain('?mode=ro');
  });

  test('rejects path traversal', () => {
    expect(() => buildPackSqliteCommand('../evil.db', '/tmp/x.sqlite.gz')).toThrow(/\.\./);
  });
});

describe('sqlite snapshot temp dir', () => {
  test('snapshots under ${TMPDIR:-/tmp} with a trap and a space check', () => {
    const cmd = buildPackSqliteStreamCommand('/var/lib/app/data.db');
    expect(cmd).toContain('tdir="${TMPDIR:-/tmp}"');
    expect(cmd).toContain('mktemp "$tdir/lazybackup-sqlite-XXXXXX") || exit 1');
    expect(cmd).not.toContain('mktemp /tmp/lazybackup-sqlite');
    expect(cmd).toContain(`trap 'clean; exit 143' HUP INT TERM`);
    expect(cmd).toContain('df -Pk "$tdir"');
    expect(cmd).toContain('WARNING: low space for the SQLite snapshot');
    // The check runs before the snapshot is written.
    expect(cmd.indexOf('df -Pk')).toBeLessThan(cmd.indexOf('mktemp'));
  });

  /** Run the stream command with a shell-function `df` stub (functions beat PATH). */
  async function runSqliteStream(options: { dfBody: string; tmpDir: string; db: string }) {
    const script = `df() { ${options.dfBody}; }; ${buildPackSqliteStreamCommand(options.db)}`;
    return spawnSync('sh', ['-c', script], {
      env: { ...process.env, TMPDIR: options.tmpDir },
    });
  }

  async function withSqliteDb<T>(fn: (dir: string, db: string, snapDir: string) => Promise<T>) {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-tmpdir-'));
    try {
      const db = path.join(dir, 'app.db');
      const handle = new Database(db);
      handle.run('CREATE TABLE t(x TEXT)');
      handle.run("INSERT INTO t VALUES ('hello')");
      handle.close();
      const snapDir = path.join(dir, 'snap-tmp');
      await fs.mkdir(snapDir);
      return await fn(dir, db, snapDir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test('warns once on stderr when the snapshot dir is smaller than the database', async () => {
    await withSqliteDb(async (dir, db, snapDir) => {
      const dfArgs = path.join(dir, 'df-args');
      const result = await runSqliteStream({
        db,
        tmpDir: snapDir,
        // 0 KiB available: always below the database size.
        dfBody: `printf '%s\\n' "$*" > '${dfArgs}'; printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 10 10 0 100%% /x\\n'`,
      });
      expect(result.status).toBe(0);
      const stderr = result.stderr.toString();
      expect(stderr.match(/WARNING: low space for the SQLite snapshot/g)).toHaveLength(1);
      expect(stderr).toContain(`${snapDir} has 0 MiB free`);
      expect((await fs.readFile(dfArgs, 'utf8')).trim()).toBe(`-Pk ${snapDir}`);
      // Never fatal: the archive is still produced and the snapshot removed.
      expect(gunzipSync(result.stdout).length).toBeGreaterThan(0);
      expect(await fs.readdir(snapDir)).toEqual([]);
    });
  });

  test('stays quiet with room or when df fails', async () => {
    await withSqliteDb(async (_dir, db, snapDir) => {
      const roomy = await runSqliteStream({
        db,
        tmpDir: snapDir,
        dfBody: `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 99999999 1 99999998 1%% /x\\n'`,
      });
      expect(roomy.status).toBe(0);
      expect(roomy.stderr.toString()).not.toContain('low space');
      const broken = await runSqliteStream({ db, tmpDir: snapDir, dfBody: 'return 1' });
      expect(broken.status).toBe(0);
      expect(broken.stderr.toString()).not.toContain('low space');
      expect(gunzipSync(broken.stdout).length).toBeGreaterThan(0);
      expect(await fs.readdir(snapDir)).toEqual([]);
    });
  });

  test('a missing TMPDIR fails the run instead of snapshotting nowhere', async () => {
    await withSqliteDb(async (dir, db) => {
      const result = await runSqliteStream({
        db,
        tmpDir: path.join(dir, 'does-not-exist'),
        dfBody: 'return 1',
      });
      expect(result.status).not.toBe(0);
    });
  });
});

const execFileAsync = promisify(execFile);

async function sqlite3Available(): Promise<boolean> {
  try {
    await execFileAsync('sqlite3', ['-version']);
    return true;
  } catch {
    return false;
  }
}

const hasSqlite3 = await sqlite3Available();

describe.skipIf(!hasSqlite3)('sqlite live dump', () => {
  test('packs and restores a file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-sqlite-'));
    const dbPath = path.join(dir, 'app.db');
    const restored = path.join(dir, 'restored.db');
    await execFileAsync('sqlite3', [dbPath, 'CREATE TABLE t(x); INSERT INTO t VALUES (1);']);
    try {
      const packed = await packDatabaseDumpLocal({
        engine: 'sqlite',
        client: 'native',
        user: 'sqlite',
        database: dbPath,
      });
      expect(packed.archivePath.endsWith('.sqlite.gz')).toBe(true);
      await restoreDatabaseLocal(
        { engine: 'sqlite', client: 'native', user: 'sqlite', database: restored },
        { kind: 'file', path: packed.archivePath }
      );
      const { stdout } = await execFileAsync('sqlite3', [restored, 'SELECT x FROM t;']);
      expect(stdout.trim()).toBe('1');
      if (packed.tmpDir) await fs.rm(packed.tmpDir, { recursive: true, force: true });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('packDatabaseDumpRemote streams over ssh', () => {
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
    chunks?: Buffer[];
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

  function fakePasswordSsh(): {
    ssh: { putFile: () => Promise<void>; execCommand: (cmd: string) => Promise<unknown> };
    commands: string[];
  } {
    const commands: string[] = [];
    return {
      commands,
      ssh: {
        putFile: async () => {},
        execCommand: async (cmd: string) => {
          commands.push(cmd);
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
      },
    };
  }

  const target = {
    username: 'deploy',
    host: '10.0.0.5',
    port: 22,
    identityKeyPath: '/tmp/lazybackup-ssh/id-test',
  };

  test('writes the gzip stream to a local 0600 file and removes remote temp dirs', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-stream-'));
    const outputPath = path.join(dir, 'appdb.sql.gz');
    const payload = gzipSync(Buffer.from('dump-data'));
    const { spawnImpl, invocations } = fakeDownloadSpawn({ chunks: [payload] });
    const { ssh, commands } = fakePasswordSsh();

    try {
      const result = await packDatabaseDumpRemote({
        ssh: ssh as never,
        conn: basePostgres,
        outputPath,
        target,
        spawnImpl,
      });

      expect(result.archivePath).toBe(outputPath);
      expect(result.bytes).toBe(payload.length);
      expect(gunzipSync(await fs.readFile(outputPath)).toString()).toBe('dump-data');
      expect((await fs.stat(outputPath)).mode & 0o777).toBe(0o600);

      const remoteCommand = invocations[0]!.args.at(-1)!;
      expect(remoteCommand).toContain('pg_dump');
      expect(remoteCommand).toContain('} | gzip; gz=$?');
      expect(remoteCommand).not.toMatch(/gzip\s*>/);
      expect(invocations[0]!.args.at(-2)).toBe('deploy@10.0.0.5');
      // The dump file is not written on the source; only the byte-sized status
      // file and the tiny password dir are created there.
      expect(commands.some((cmd) => cmd.includes('mktemp -d /tmp/lazybackup-db-'))).toBe(
        false
      );
      expect(commands.some((cmd) => cmd.includes('lazybackup-dbstatus'))).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('deletes the partial local file and reports remote stderr on failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-stream-'));
    const outputPath = path.join(dir, 'appdb.sql.gz');
    const { spawnImpl } = fakeDownloadSpawn({
      chunks: [Buffer.from('partial-gzip')],
      code: 1,
      stderr: 'pg_dump: error: connection to server failed',
    });
    const { ssh } = fakePasswordSsh();

    try {
      const error = await packDatabaseDumpRemote({
        ssh: ssh as never,
        conn: basePostgres,
        outputPath,
        target,
        spawnImpl,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('Failed to dump database appdb');
      expect((error as Error).message).toContain('pg_dump: error: connection to server failed');
      expect(await fs.stat(outputPath).catch(() => null)).toBeNull();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('sqlite streams without creating a remote password file or temp dir', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-db-stream-'));
    const outputPath = path.join(dir, 'data.sqlite.gz');
    const payload = gzipSync(Buffer.from('sqlite-bytes'));
    const { spawnImpl, invocations } = fakeDownloadSpawn({ chunks: [payload] });
    const failingSsh = {
      putFile: async () => {
        throw new Error('putFile must not be called for sqlite');
      },
      execCommand: async () => {
        throw new Error('execCommand must not be called for sqlite');
      },
    };

    try {
      const result = await packDatabaseDumpRemote({
        ssh: failingSsh as never,
        conn: baseSqlite,
        outputPath,
        target,
        spawnImpl,
      });

      expect(result.bytes).toBe(payload.length);
      const remoteCommand = invocations[0]!.args.at(-1)!;
      expect(remoteCommand).toContain('sqlite3');
      expect(remoteCommand).toContain('gzip -c "$tmp"');
      expect(remoteCommand).not.toMatch(/gzip -c "\$tmp"\s*>/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('local docker client errors', () => {
  test('docker exec dump explains how to reach the host Docker socket', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-docker-socket-'));
    const previousDockerHost = process.env.DOCKER_HOST;
    try {
      process.env.DOCKER_HOST = `unix://${path.join(dir, 'missing.sock')}`;
      const conn: DatabaseConnection = {
        engine: 'postgres',
        client: 'docker',
        container: 'app-db',
        host: '127.0.0.1',
        port: 5432,
        user: 'app',
        password: 'secret',
        database: 'app',
      };
      const expectDockerHint = (message: string) => {
        expect(
          message.includes('-v /var/run/docker.sock:/var/run/docker.sock') ||
            message.includes('The Docker CLI is not installed')
        ).toBe(true);
      };
      const dumpError = await packDatabaseDumpLocal(conn, {
        outputPath: path.join(dir, 'app.sql.gz'),
      }).catch((err: unknown) => err);
      expect((dumpError as Error).message).toContain('Failed to dump database app');
      expectDockerHint((dumpError as Error).message);
      expect((dumpError as Error).message).not.toContain('secret');

      const testError = await testDatabaseConnectionLocal(conn).catch((err: unknown) => err);
      expectDockerHint((testError as Error).message);
    } finally {
      if (previousDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previousDockerHost;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('packDatabaseDumpLocal direct output', () => {
  test('a native dump never returns the dumped data as command output', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pg-stdout-'));
    const previousPath = process.env.PATH;
    try {
      const script = '#!/bin/sh\necho "COPY users: secret-hash"\necho "pg_dump: note" >&2\n';
      await fs.writeFile(path.join(dir, 'pg_dump'), script, { mode: 0o755 });
      process.env.PATH = `${dir}:${previousPath}`;
      const packed = await packDatabaseDumpLocal(
        { engine: 'postgres', client: 'native', host: 'h', port: 5432, user: 'u', password: 'p', database: 'app' },
        { outputPath: path.join(dir, 'app.sql.gz') }
      );
      // stdout/stderr end up in the run log, which is not protected like the backup is.
      expect(packed.stdout).toBe('');
      expect(packed.stderr).toBe('pg_dump: note\n');
      expect(gunzipSync(await fs.readFile(packed.archivePath)).toString()).toBe(
        'COPY users: secret-hash\n'
      );
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('writes the dump to the caller path without creating a temp directory', async () => {
    const { Database } = await import('bun:sqlite');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-sqlite-direct-'));
    const dbPath = path.join(dir, 'live.db');
    const destDir = path.join(dir, 'dest');
    await fs.mkdir(destDir);
    try {
      const db = new Database(dbPath, { create: true });
      db.run('CREATE TABLE t (x INTEGER)');
      db.run('INSERT INTO t VALUES (7)');
      db.close();

      const outputPath = path.join(destDir, '.live.sqlite.gz.test.partial');
      const packed = await packDatabaseDumpLocal(
        {
          engine: 'sqlite',
          client: 'native',
          user: 'sqlite',
          database: dbPath,
        },
        { outputPath }
      );

      expect(packed.tmpDir).toBeNull();
      expect(packed.archivePath).toBe(outputPath);
      expect(await fs.readdir(destDir)).toEqual(['.live.sqlite.gz.test.partial']);
      const restored = path.join(dir, 'restored.db');
      await fs.writeFile(restored, gunzipSync(await fs.readFile(packed.archivePath)));
      const check = new Database(restored, { readonly: true });
      const row = check.query('SELECT x FROM t').get() as { x: number };
      check.close();
      expect(row.x).toBe(7);
      // SQLite dumps from a server are 0600; local direct dumps keep that too.
      expect((await fs.stat(outputPath)).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});


describe('MySQL/MariaDB events probe', () => {
  async function withFakeMysql<T>(
    scriptBody: string,
    fn: (paths: { argsFile: string; pwFile: string }) => Promise<T>
  ): Promise<T> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-mysql-probe-'));
    const bin = path.join(dir, 'mysql');
    const argsFile = path.join(dir, 'args');
    const pwFile = path.join(dir, 'pw');
    const previousPath = process.env.PATH;
    try {
      await fs.writeFile(
        bin,
        `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argsFile)}\nprintf '%s' "$MYSQL_PWD" > ${JSON.stringify(pwFile)}\n${scriptBody}\n`,
        { mode: 0o755 }
      );
      process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
      return await fn({ argsFile, pwFile });
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  test('local probe succeeds → includeEvents with no warning', async () => {
    const result = await withFakeMysql('echo event1', async ({ argsFile, pwFile }) => {
      const probe = await probeMysqlEventsLocal(baseMysql);
      return { probe, args: await fs.readFile(argsFile, 'utf8'), pw: await fs.readFile(pwFile, 'utf8') };
    });
    expect(result.probe).toEqual({ includeEvents: true, warning: null });
    expect(result.args).toContain('SHOW EVENTS FROM `shop`');
    // The password travels through MYSQL_PWD, never argv.
    expect(result.args).not.toContain('pw');
    expect(result.pw).toBe('pw');
  });

  test('local probe failure → dump continues without events and one warning line', async () => {
    const result = await withFakeMysql(
      `echo "ERROR 1227 (42000): Access denied; you need the EVENT privilege" >&2; exit 1`,
      async () => probeMysqlEventsLocal(baseMysql)
    );
    expect(result.includeEvents).toBe(false);
    expect(result.warning).toBeTruthy();
    expect(result.warning).not.toContain('\n');
    expect(result.warning).toContain('WARNING:');
    expect(result.warning).toContain('scheduled events were not included');
    expect(result.warning).toContain('GRANT EVENT ON `shop`.*');
    expect(result.warning).toContain('EVENT privilege');
  });

  test('local probe spawn error never fails the run', async () => {
    const previousPath = process.env.PATH;
    process.env.PATH = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-nomysql-'));
    try {
      const result = await probeMysqlEventsLocal({
        ...baseMysql,
        engine: 'mariadb',
      });
      expect(result.includeEvents).toBe(false);
      expect(result.warning).toContain('WARNING:');
      expect(result.warning).toContain('GRANT EVENT ON `shop`.*');
    } finally {
      process.env.PATH = previousPath;
    }
  });

  function fakeRemoteSsh(result: { code: number; stdout?: string; stderr?: string }) {
    const commands: string[] = [];
    let put = 0;
    return {
      commands,
      get putCount() {
        return put;
      },
      ssh: {
        putFile: async () => {
          put += 1;
        },
        execCommand: async (command: string) => {
          commands.push(command);
          if (command.includes('mktemp')) {
            return { code: 0, signal: null, stdout: '/tmp/lazybackup-dbpw-test\n', stderr: '' };
          }
          if (command.includes('SHOW EVENTS')) {
            return {
              code: result.code,
              signal: null,
              stdout: result.stdout ?? '',
              stderr: result.stderr ?? '',
            };
          }
          return { code: 0, signal: null, stdout: '', stderr: '' };
        },
      },
    };
  }

  test('remote probe succeeds over SSH and cleans the password file', async () => {
    const fake = fakeRemoteSsh({ code: 0, stdout: 'ev1\n' });
    const probe = await probeMysqlEventsRemote({
      ssh: fake.ssh as never,
      conn: baseMysql,
    });
    expect(probe).toEqual({ includeEvents: true, warning: null });
    expect(fake.putCount).toBe(1);
    const probeCmd = fake.commands.find((c) => c.includes('SHOW EVENTS'))!;
    expect(probeCmd).toContain('--defaults-extra-file=');
    expect(probeCmd).not.toContain(' pw');
    expect(fake.commands.some((c) => c.startsWith('rm -rf'))).toBe(true);
  });

  test('remote probe failure returns warning without throwing', async () => {
    const fake = fakeRemoteSsh({
      code: 1,
      stderr: 'ERROR 1044 (42000): Access denied for user',
    });
    const probe = await probeMysqlEventsRemote({
      ssh: fake.ssh as never,
      conn: { ...baseMysql, engine: 'mariadb' },
    });
    expect(probe.includeEvents).toBe(false);
    expect(probe.warning).toContain('WARNING:');
    expect(probe.warning).toContain('GRANT EVENT ON `shop`.*');
    expect(probe.warning).toContain('Access denied for user');
    expect(fake.commands.some((c) => c.startsWith('rm -rf'))).toBe(true);
  });
});

describe('database target overrides and connection-only probes', () => {
  test('query and test commands can target the maintenance database or none', () => {
    const pg = buildClientQueryCommand(basePostgres, 'SELECT 1', {
      connectDatabase: 'postgres',
    });
    expect(pg).toContain("-d 'postgres'");
    expect(pg).not.toContain("-d 'appdb'");

    const mysqlNoDb = buildClientQueryCommand(baseMysql, 'SELECT 1', {
      connectDatabase: null,
    });
    expect(mysqlNoDb).not.toContain("'shop'");
    expect(buildDatabaseTestCommand(baseMysql, { connectDatabase: null })).not.toContain(
      "'shop'"
    );
    expect(
      buildDatabaseTestCommand(basePostgres, { connectDatabase: 'template1' })
    ).toContain("-d 'template1'");
  });

  test('connectionOnly probes postgres then template1 and succeeds', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pg-connection-only-'));
    const previousPath = process.env.PATH;
    try {
      const logFile = path.join(dir, 'args.log');
      const script = `#!/bin/sh
printf '%s\\n' "$*" >> '${logFile}'
case "$*" in
  *"-d template1"*) echo 1; exit 0;;
  *) echo 'psql: error: connection to server failed: FATAL: database "postgres" does not exist' >&2; exit 2;;
esac
`;
      await fs.writeFile(path.join(dir, 'psql'), script, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
      const result = await testDatabaseConnectionLocal(
        { ...basePostgres, database: 'missingdb' },
        { connectionOnly: true }
      );
      expect(result.stdout).toBe('1');
      const logged = await fs.readFile(logFile, 'utf8');
      expect(logged).toContain('-d postgres');
      expect(logged).toContain('-d template1');
      expect(logged).not.toContain('missingdb');
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('restoreDatabaseLocal creates the database when asked and keeps a bad load out', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-pg-create-restore-'));
    const previousPath = process.env.PATH;
    try {
      const logFile = path.join(dir, 'calls.log');
      const loadedFile = path.join(dir, 'loaded.sql');
      const script = `#!/bin/sh
case "$*" in
  *" -c "*) printf '%s\\n' "$*" >> '${logFile}'; exit 0;;
esac
cat > '${loadedFile}'
`;
      await fs.writeFile(path.join(dir, 'psql'), script, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
      const conn: DatabaseConnection = {
        engine: 'postgres',
        client: 'native',
        host: '127.0.0.1',
        port: 5432,
        user: 'newuser',
        password: 'newpass',
        database: 'newdb',
      };
      const input = {
        kind: 'stream' as const,
        label: 'newdb.sql.gz',
        rawSize: null,
        size: null,
        open: () => Readable.from([gzipSync('CREATE TABLE t (v text);\n')]),
      } as RestoreArtifactInput;
      const result = await restoreDatabaseLocal(
        conn,
        input,
        { createDatabase: true }
      );
      expect(result.notes).toContain('Created database "newdb" on the target.');
      const calls = await fs.readFile(logFile, 'utf8');
      expect(calls).toContain('CREATE DATABASE "newdb"');
      expect(calls).not.toContain('newpass');
      expect(await fs.readFile(loadedFile, 'utf8')).toContain('CREATE TABLE t');
    } finally {
      process.env.PATH = previousPath;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('buildPgpassContents', () => {
  test('matches any database, so creating the target can use the maintenance one', async () => {
    const { buildPgpassContents } = await import('./index');
    const line = buildPgpassContents({
      engine: 'postgres',
      client: 'native',
      user: 'app:owner',
      password: 'a:b\\c',
      database: 'shop',
    } as Parameters<typeof buildPgpassContents>[0]);
    expect(line).toBe('*:*:*:app\\:owner:a\\:b\\\\c\n');
  });
});
