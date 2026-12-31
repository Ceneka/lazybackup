/**
 * What the client really receives, and what is left running, when a database
 * restore is cut, cancelled or refused. Fake `psql` / `mysql` programs on PATH
 * stand in for the servers.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { gunzipSync, gzipSync } from 'zlib';
import type { RestoreArtifactInput } from '@/lib/backup/restore-input';
import { restoreDatabaseLocal, type DatabaseConnection } from './index';
import { loadSqlDump } from './restore-load';

let dir: string;
const previousPath = process.env.PATH;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbtest-restore-load-'));
  process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`;
});

afterEach(async () => {
  process.env.PATH = previousPath;
  await fs.rm(dir, { recursive: true, force: true });
});

function conn(engine: 'postgres' | 'mysql'): DatabaseConnection {
  return {
    engine,
    client: 'native',
    host: '127.0.0.1',
    user: 'app',
    password: 'pw',
    database: 'app',
  };
}

/** Queries (`-c` / `-e`) go to `queries`, a load's stdin to `loaded`. */
async function fakeClient(name: string, load: string, query = ''): Promise<void> {
  await fs.writeFile(
    path.join(dir, name),
    `#!/bin/sh
for a in "$@"; do case "$a" in -c|-e) printf '%s\\n' "$*" >> '${dir}/queries'; ${query}
exit 0;; esac; done
echo $$ > '${dir}/client.pid'
${load}
`,
    { mode: 0o755 }
  );
}

const read = (name: string) => fs.readFile(path.join(dir, name), 'utf8').catch(() => '');

/** A dump whose second pass delivers only part of the bytes, then fails or hangs. */
function cutInput(sql: string, how: 'error' | 'hang'): RestoreArtifactInput {
  const gz = gzipSync(sql, { level: 0 });
  let opens = 0;
  return {
    kind: 'stream',
    label: 'app.sql.gz',
    rawSize: null,
    size: null,
    open: () => {
      opens += 1;
      if (opens === 1) return Readable.from([gz]);
      let sent = false;
      return new Readable({
        read() {
          if (!sent) {
            sent = true;
            this.push(gz.subarray(0, Math.floor(gz.length / 2)));
          } else if (how === 'error') {
            this.destroy(new Error('chunk store went away'));
          }
        },
      });
    },
  } as RestoreArtifactInput;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const SQL = Array.from({ length: 20_000 }, (_, i) => `INSERT INTO t VALUES (${i});\n`).join('');

describe('PostgreSQL restore', () => {
  test('COMMIT is the end of a complete load', async () => {
    await fakeClient('psql', `cat > '${dir}/loaded'`);
    await restoreDatabaseLocal(conn('postgres'), {
      kind: 'stream',
      label: 'x',
      rawSize: null,
      size: null,
      open: () => Readable.from([gzipSync(SQL)]),
    } as RestoreArtifactInput);
    const loaded = await read('loaded');
    expect(loaded).toContain('BEGIN;\nINSERT INTO t VALUES (0);');
    expect(loaded.endsWith('VALUES (19999);\n\nCOMMIT;\n')).toBe(true);
  });

  test('an input that fails halfway never sends COMMIT and says nothing changed', async () => {
    await fakeClient('psql', `cat > '${dir}/loaded'`, 'echo 0');
    const error = await restoreDatabaseLocal(
      conn('postgres'),
      cutInput(SQL, 'error')
    ).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('chunk store went away');
    expect((error as Error).message).toContain('the target database was not changed');
    expect(await read('loaded')).not.toContain('COMMIT;');
  });

  test('cancel stops the client itself, ends its session and commits nothing', async () => {
    // Ignores SIGTERM like a client blocked on a long statement.
    await fakeClient('psql', `trap '' TERM\ncat > '${dir}/loaded'\nsleep 60`, 'echo 0');
    const controller = new AbortController();
    const lines: string[] = [];
    const running = restoreDatabaseLocal(conn('postgres'), cutInput(SQL, 'hang'), {
      signal: controller.signal,
      onLog: (line) => lines.push(line),
    }).catch((caught: unknown) => caught);
    await waitFor(async () => (await read('loaded')).includes('BEGIN;'), 'the load to start');
    controller.abort(new Error('Cancelled by user'));
    expect(await running).toBeInstanceOf(Error);
    const pid = Number(await read('client.pid'));
    await waitFor(() => !isAlive(pid), 'the client to stop');
    expect(await read('loaded')).not.toContain('COMMIT;');
    expect(await read('queries')).toContain('pg_terminate_backend');
    expect(lines.join('\n')).toContain('the target database was not changed');
  });

  test('a dump that was cut when it was made is refused before the client starts', async () => {
    await fakeClient('psql', `cat > '${dir}/loaded'`);
    await expect(
      restoreDatabaseLocal(conn('postgres'), {
        kind: 'stream',
        label: 'x',
        rawSize: null,
        size: null,
        open: () => Readable.from([gzipSync('COPY public.t (id) FROM stdin;\n1\n')]),
      } as RestoreArtifactInput)
    ).rejects.toThrow('middle of a table');
    expect(await read('client.pid')).toBe('');
  });

  test('explains objects that were created after the backup', async () => {
    await expect(
      loadSqlDump({
        conn: { engine: 'postgres', database: 'app' },
        input: cutInput('SELECT 1;\n', 'hang'),
        compress: false,
        query: async () => ({ stdout: '', stderr: '', code: 0 }),
        load: async () => {
          throw new Error(
            'ERROR:  cannot drop table public.t because other objects depend on it'
          );
        },
      })
    ).rejects.toThrow(/rolled the restore back.*Objects created after this backup/s);
  });
});

describe('MySQL restore', () => {
  const load = (
    sql: string | Buffer,
    options: {
      settings?: string;
      fail?: string;
      compress?: boolean;
      onSql?: (sql: Buffer) => void;
    } = {}
  ) =>
    loadSqlDump({
      conn: { engine: 'mysql', database: 'shop' },
      input: {
        kind: 'stream',
        label: 'x',
        rawSize: null,
        size: null,
        open: () => Readable.from([gzipSync(sql)]),
      } as RestoreArtifactInput,
      compress: options.compress ?? false,
      query: async () => ({
        stdout: `${options.settings ?? '8.0.40\t67108864'}\n`,
        stderr: '',
        code: 0,
      }),
      load: async (stream) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        options.onSql?.(Buffer.concat(chunks));
        if (options.fail) throw new Error(options.fail);
        return { stderr: 'lazybackup-connection=7\n' };
      },
    });

  test('a failed load says the target is partially restored', async () => {
    await expect(
      load('SELECT 1;\n', {
        fail: 'lazybackup-connection=7\nERROR 1064 (42000) at line 9: You have an error',
      })
    ).rejects.toThrow(/database shop on the target is PARTIALLY RESTORED/);
  });

  test('a refused login says nothing was changed and how to create the user', async () => {
    await expect(
      load('SELECT 1;\n', { fail: 'ERROR 1045 (28000): Access denied' })
    ).rejects.toThrow(
      /Could not connect\. Nothing was changed\..*CREATE USER 'user'.*Roles and grants are not part of the dump/s
    );
  });

  test('a missing database says nothing was changed and how to create it', async () => {
    await expect(
      load('SELECT 1;\n', {
        fail: "ERROR 1049 (42000): Unknown database 'shop'",
      })
    ).rejects.toThrow(
      /Could not connect\. Nothing was changed\..*CREATE DATABASE `shop`;.*Create the database if it does not exist/s
    );
  });

  test('a row larger than max_allowed_packet is refused before the load', async () => {
    let started = false;
    await expect(
      load(`INSERT INTO \`t\` VALUES ('${'x'.repeat(5000)}');\n`, {
        settings: '8.0.40\t4096',
        onSql: () => {
          started = true;
        },
      })
    ).rejects.toThrow(/max_allowed_packet.*not changed.*SET GLOBAL max_allowed_packet = 1048576/s);
    expect(started).toBe(false);
  });

  test('a MariaDB dump with generated column values is refused for MySQL only', async () => {
    const sql =
      '-- MariaDB dump 10.19\nCREATE TABLE `g` (\n  `a` int,\n  `b` int GENERATED ALWAYS AS (`a`) STORED\n);\nINSERT INTO `g` VALUES (1,1);\n';
    await expect(load(sql)).rejects.toThrow(/generated columns \(table g\)/);
    await load(sql, { settings: '11.4.2-MariaDB\t67108864' });
  });

  test('compresses the filtered SQL for a remote client and hides the connection id', async () => {
    let sent = Buffer.alloc(0);
    const result = await load('SET @@SESSION.SQL_LOG_BIN= 0;\nSELECT 1;\n', {
      compress: true,
      onSql: (sql) => {
        sent = sql;
      },
    });
    const sql = gunzipSync(sent).toString();
    expect(sql).not.toContain('SQL_LOG_BIN');
    expect(sql).toContain('SELECT 1;');
    expect(result.stderr).toBe('');
  });

  test('cancel stops the client and kills the statement on the server', async () => {
    await fakeClient('mysql', `echo lazybackup-connection=42 >&2\ncat > '${dir}/loaded'\nsleep 60`);
    const controller = new AbortController();
    const lines: string[] = [];
    const running = restoreDatabaseLocal(conn('mysql'), cutInput(SQL, 'hang'), {
      signal: controller.signal,
      onLog: (line) => lines.push(line),
    }).catch((caught: unknown) => caught);
    await waitFor(async () => (await read('loaded')).includes('VALUES (0)'), 'the load to start');
    controller.abort(new Error('Cancelled by user'));
    expect(await running).toBeInstanceOf(Error);
    const pid = Number(await read('client.pid'));
    await waitFor(() => !isAlive(pid), 'the client to stop');
    expect(await read('queries')).toContain('KILL 42');
    expect(lines.join('\n')).toContain('PARTIALLY RESTORED');
  });
});

describe('database creation and connection failures', () => {
  const input = (sql: string): RestoreArtifactInput =>
    ({
      kind: 'stream',
      label: 'x',
      rawSize: null,
      size: null,
      open: () => Readable.from([gzipSync(sql)]),
    }) as RestoreArtifactInput;

  const consume = async (stream: Readable) => {
    for await (const _chunk of stream) {
      // drain
    }
  };

  test('Postgres creates a missing database through postgres after pass 1', async () => {
    const calls: Array<{ sql: string; database?: string | null }> = [];
    const result = await loadSqlDump({
      conn: { engine: 'postgres', database: 'app' },
      input: input('CREATE TABLE t (v text);\nINSERT INTO t VALUES (\'x\');\n'),
      compress: false,
      createDatabase: true,
      query: async (sql, _signal, database) => {
        calls.push({ sql, database });
        if (sql.startsWith('SELECT 1 FROM pg_database')) {
          return { stdout: '', stderr: '', code: 0 };
        }
        if (sql === 'CREATE DATABASE "app"') {
          return { stdout: '', stderr: '', code: 0 };
        }
        return { stdout: '', stderr: `unexpected query: ${sql}`, code: 1 };
      },
      load: async (stream) => {
        await consume(stream);
        return { stderr: '' };
      },
    });
    expect(result.notes).toContain('Created database "app" on the target.');
    expect(calls).toContainEqual({
      sql: 'CREATE DATABASE "app"',
      database: 'postgres',
    });
    expect(calls[0]?.database).toBe('postgres');
  });

  test('Postgres falls back to template1 when postgres is not available', async () => {
    const calls: Array<{ sql: string; database?: string | null }> = [];
    const result = await loadSqlDump({
      conn: { engine: 'postgres', database: 'app' },
      input: input('SELECT 1;\n'),
      compress: false,
      createDatabase: true,
      query: async (sql, _signal, database) => {
        calls.push({ sql, database });
        if (database === 'postgres') {
          return {
            stdout: '',
            stderr:
              'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  database "postgres" does not exist',
            code: 1,
          };
        }
        if (sql.startsWith('SELECT 1 FROM pg_database')) {
          return { stdout: '', stderr: '', code: 0 };
        }
        if (sql === 'CREATE DATABASE "app"') {
          return { stdout: '', stderr: '', code: 0 };
        }
        return { stdout: '', stderr: `unexpected query: ${sql}`, code: 1 };
      },
      load: async (stream) => {
        await consume(stream);
        return { stderr: '' };
      },
    });
    expect(result.notes?.[0]).toContain('Created database');
    expect(calls).toContainEqual({
      sql: 'CREATE DATABASE "app"',
      database: 'template1',
    });
  });

  test('Postgres notes an existing database and runs no CREATE', async () => {
    const calls: string[] = [];
    const result = await loadSqlDump({
      conn: { engine: 'postgres', database: 'app' },
      input: input('SELECT 1;\n'),
      compress: false,
      createDatabase: true,
      query: async (sql) => {
        calls.push(sql);
        return { stdout: '1\n', stderr: '', code: 0 };
      },
      load: async (stream) => {
        await consume(stream);
        return { stderr: '' };
      },
    });
    expect(calls).toEqual(["SELECT 1 FROM pg_database WHERE datname = 'app'"]);
    expect(result.notes?.[0]).toContain('already exists');
  });

  test('Postgres reports missing CREATE permission clearly and changes nothing', async () => {
    await expect(
      loadSqlDump({
        conn: { engine: 'postgres', database: 'app' },
        input: input('SELECT 1;\n'),
        compress: false,
        createDatabase: true,
        query: async (sql) => {
          if (sql.startsWith('SELECT 1 FROM pg_database')) {
            return { stdout: '', stderr: '', code: 0 };
          }
          return {
            stdout: '',
            stderr:
              'psql: error: ERROR:  permission denied to create database',
            code: 1,
          };
        },
        load: async (stream) => {
          await consume(stream);
          return { stderr: '' };
        },
      })
    ).rejects.toThrow(/cannot create databases.*Nothing was changed/s);
  });

  test('a bad dump creates nothing', async () => {
    let queries = 0;
    await expect(
      loadSqlDump({
        conn: { engine: 'postgres', database: 'app' },
        input: input('COPY public.t (id) FROM stdin;\n1\n'),
        compress: false,
        createDatabase: true,
        query: async () => {
          queries += 1;
          return { stdout: '', stderr: '', code: 0 };
        },
        load: async (stream) => {
          await consume(stream);
          return { stderr: '' };
        },
      })
    ).rejects.toThrow(/middle of a table/);
    expect(queries).toBe(0);
  });

  test('a MySQL empty dump creates nothing', async () => {
    let queries = 0;
    await expect(
      loadSqlDump({
        conn: { engine: 'mysql', database: 'shop' },
        input: input(''),
        compress: false,
        createDatabase: true,
        query: async (sql) => {
          queries += 1;
          return { stdout: '8.0.40\t67108864', stderr: '', code: 0 };
        },
        load: async (stream) => {
          await consume(stream);
          return { stderr: '' };
        },
      })
    ).rejects.toThrow(/the dump is empty/);
    expect(queries).toBe(0);
  });

  test('a corrupt gzip creates nothing', async () => {
    let queries = 0;
    await expect(
      loadSqlDump({
        conn: { engine: 'postgres', database: 'app' },
        input: {
          kind: 'stream',
          label: 'bad.sql.gz',
          rawSize: null,
          size: null,
          open: () => Readable.from([Buffer.from('not a gzip stream')]),
        } as RestoreArtifactInput,
        compress: false,
        createDatabase: true,
        query: async () => {
          queries += 1;
          return { stdout: '', stderr: '', code: 0 };
        },
        load: async (stream) => {
          await consume(stream);
          return { stderr: '' };
        },
      })
    ).rejects.toThrow(/gzip integrity check/);
    expect(queries).toBe(0);
  });

  test('a failure after creation says the database was created and kept', async () => {
    await expect(
      loadSqlDump({
        conn: { engine: 'postgres', database: 'app' },
        input: input('SELECT 1;\n'),
        compress: false,
        createDatabase: true,
        query: async (sql) => {
          if (sql.startsWith('SELECT 1 FROM pg_database')) {
            return { stdout: '', stderr: '', code: 0 };
          }
          return { stdout: '', stderr: '', code: 0 };
        },
        load: async () => {
          throw new Error('psql: ERROR:  syntax error at or near "bogus"');
        },
      })
    ).rejects.toThrow(
      /PostgreSQL rolled the restore back.*The database "app" was created by this restore and was not dropped/s
    );
  });

  test('Postgres connection failures say nothing was changed and how to fix it', async () => {
    const common = {
      input: input('SELECT 1;\n'),
      compress: false as const,
      query: async () => ({ stdout: '', stderr: '', code: 1 }),
    };
    await expect(
      loadSqlDump({
        ...common,
        conn: { engine: 'postgres', database: 'app' },
        load: async () => {
          throw new Error(
            'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  role "ghost" does not exist'
          );
        },
      })
    ).rejects.toThrow(
      /Could not connect\. Nothing was changed\..*CREATE ROLE "ghost".*Roles and grants are not part of the dump/s
    );
    await expect(
      loadSqlDump({
        ...common,
        conn: { engine: 'postgres', database: 'app' },
        load: async () => {
          throw new Error(
            'psql: error: connection to server at "127.0.0.1", port 5432 failed: FATAL:  database "app" does not exist'
          );
        },
      })
    ).rejects.toThrow(
      /Could not connect\. Nothing was changed\..*CREATE DATABASE "app".*Create the database if it does not exist/s
    );
  });

  test('a lost connection during commit keeps the ambiguous-commit message', async () => {
    const error = await loadSqlDump({
      conn: { engine: 'postgres', database: 'app' },
      input: input('SELECT 1;\n'),
      compress: false,
      query: async () => ({ stdout: '0', stderr: '', code: 0 }),
      load: async (stream) => {
        await consume(stream);
        throw new Error('connection to server was lost unexpectedly');
      },
    }).catch((caught: unknown) => caught as Error);
    expect(error.message).toContain(
      'The connection was lost while the restore was being committed'
    );
    expect(error.message).not.toContain('Could not connect');
  });

  test('MySQL/MariaDB creates a missing database with quoted identifier', async () => {
    const calls: Array<{ sql: string; database?: string | null }> = [];
    const result = await loadSqlDump({
      conn: { engine: 'mariadb', database: 'shop-2$' },
      input: input('CREATE TABLE `t` (`v` text);\n'),
      compress: false,
      createDatabase: true,
      query: async (sql, _signal, database) => {
        calls.push({ sql, database });
        if (sql.startsWith('SELECT VERSION()')) {
          return { stdout: '11.4.2-MariaDB\t67108864', stderr: '', code: 0 };
        }
        if (sql.startsWith('SELECT 1 FROM INFORMATION_SCHEMA')) {
          return { stdout: '', stderr: '', code: 0 };
        }
        if (sql === 'CREATE DATABASE IF NOT EXISTS `shop-2$`') {
          return { stdout: '', stderr: '', code: 0 };
        }
        return { stdout: '', stderr: `unexpected query: ${sql}`, code: 1 };
      },
      load: async (stream) => {
        await consume(stream);
        return { stderr: '' };
      },
    });
    expect(result.notes?.[0]).toBe('Created database `shop-2$` on the target.');
    expect(calls).toContainEqual({
      sql: 'CREATE DATABASE IF NOT EXISTS `shop-2$`',
      database: null,
    });
  });

  test('MySQL/MariaDB reports missing CREATE permission clearly', async () => {
    await expect(
      loadSqlDump({
        conn: { engine: 'mysql', database: 'shop' },
        input: input('SELECT 1;\n'),
        compress: false,
        createDatabase: true,
        query: async (sql) => {
          if (sql.startsWith('SELECT VERSION()')) {
            return { stdout: '8.0.40\t67108864', stderr: '', code: 0 };
          }
          if (sql.startsWith('SELECT 1 FROM INFORMATION_SCHEMA')) {
            return { stdout: '', stderr: '', code: 0 };
          }
          return {
            stdout: '',
            stderr:
              "ERROR 1044 (42000): Access denied for user 'app'@'%' to database 'shop'",
            code: 1,
          };
        },
        load: async (stream) => {
          await consume(stream);
          return { stderr: '' };
        },
      })
    ).rejects.toThrow(/cannot create databases.*Nothing was changed/s);
  });
});
