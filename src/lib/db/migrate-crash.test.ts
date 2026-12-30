import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { createClient, type Client } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as schema from './schema';

process.env.DATABASE_URL ||= 'file::memory:';
const { runMigration } = await import('./migrate');

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-migrate-crash-'));
const quiet = spyOn(console, 'log').mockImplementation(() => undefined);
afterAll(async () => {
  quiet.mockRestore();
  await fs.rm(dir, { recursive: true, force: true });
});

const OLD_CONFIGS = `CREATE TABLE backup_configs (
  id text PRIMARY KEY NOT NULL, server_id text NOT NULL, name text NOT NULL,
  source_path text NOT NULL, destination_path text NOT NULL, schedule text NOT NULL,
  exclude_patterns text, pre_backup_commands text, enabled integer DEFAULT true NOT NULL,
  created_at integer DEFAULT (unixepoch()) NOT NULL, updated_at integer DEFAULT (unixepoch()) NOT NULL,
  FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE cascade)`;
/** The table the pre-transaction rebuild created. */
const LEFTOVER = `CREATE TABLE backup_configs_new (
  id text PRIMARY KEY NOT NULL, source_kind text NOT NULL DEFAULT 'server', server_id text,
  destination_kind text NOT NULL DEFAULT 'local', destination_server_id text, name text NOT NULL,
  source_type text NOT NULL DEFAULT 'path', source_path text NOT NULL, destination_path text NOT NULL,
  schedule text NOT NULL, exclude_patterns text, pre_backup_commands text, enabled integer DEFAULT true NOT NULL,
  enable_versioning integer NOT NULL DEFAULT 0, versions_to_keep integer DEFAULT 5,
  enable_file_retention integer NOT NULL DEFAULT 0, retention_max_age integer DEFAULT 30,
  retention_max_age_unit text DEFAULT 'days', retention_min_keep integer DEFAULT 5,
  created_at integer DEFAULT (unixepoch()) NOT NULL, updated_at integer DEFAULT (unixepoch()) NOT NULL,
  FOREIGN KEY (server_id) REFERENCES servers(id) ON DELETE cascade)`;
const COPY = `INSERT INTO backup_configs_new (id, server_id, name, source_path, destination_path, schedule)
  SELECT id, server_id, name, source_path, destination_path, schedule FROM backup_configs`;

/** A database from before the From→To endpoints: 3 configs with 2 runs each. */
async function oldDatabase(name: string, extra: string[] = []): Promise<string> {
  const dbPath = path.join(dir, name);
  const client = createClient({ url: `file:${dbPath}` });
  await client.executeMultiple(`
    CREATE TABLE servers (id text PRIMARY KEY NOT NULL, name text NOT NULL, host text NOT NULL,
      port integer DEFAULT 22 NOT NULL, username text NOT NULL, auth_type text NOT NULL, password text,
      private_key text, created_at integer DEFAULT (unixepoch()) NOT NULL, updated_at integer DEFAULT (unixepoch()) NOT NULL);
    ${OLD_CONFIGS};
    CREATE TABLE backup_history (id text PRIMARY KEY NOT NULL, config_id text NOT NULL, start_time integer NOT NULL,
      end_time integer, status text NOT NULL, file_count integer, total_size integer, transferred_size integer,
      error_message text, log_output text,
      FOREIGN KEY (config_id) REFERENCES backup_configs(id) ON DELETE cascade);
    INSERT INTO servers (id, name, host, username, auth_type) VALUES ('s1', 'srv', 'h', 'u', 'password');`);
  for (const i of [1, 2, 3]) {
    await client.execute(
      `INSERT INTO backup_configs (id, server_id, name, source_path, destination_path, schedule)
       VALUES ('c${i}', 's1', 'cfg${i}', '/src${i}', '/dst${i}', '0 3 * * *')`
    );
    for (const j of [1, 2]) {
      await client.execute(
        `INSERT INTO backup_history (id, config_id, start_time, status) VALUES ('h${i}${j}', 'c${i}', 1, 'success')`
      );
    }
  }
  if (extra.length) await client.executeMultiple(`PRAGMA foreign_keys = OFF; ${extra.join(';')};`);
  client.close();
  return dbPath;
}

function open(dbPath: string, onStatement?: () => Promise<void>) {
  const client = createClient({ url: `file:${dbPath}` });
  if (onStatement) {
    const wrap = (target: Pick<Client, 'execute'>) => {
      const execute = target.execute.bind(target) as (...args: unknown[]) => Promise<never>;
      target.execute = (async (...args: unknown[]) => {
        const result = await execute(...args);
        await onStatement();
        return result;
      }) as typeof target.execute;
    };
    wrap(client);
    const transaction = client.transaction.bind(client);
    client.transaction = (async (mode: 'write') => {
      const tx = await transaction(mode);
      wrap(tx as unknown as Client);
      return tx;
    }) as typeof client.transaction;
  }
  return { client, database: drizzle(client, { schema }) };
}

async function migrate(dbPath: string, onStatement?: () => Promise<void>): Promise<void> {
  const { client, database } = open(dbPath, onStatement);
  try {
    await runMigration({ database: database as never, databaseUrl: `file:${dbPath}` });
  } finally {
    client.close();
  }
}

async function expectComplete(dbPath: string): Promise<void> {
  const client = createClient({ url: `file:${dbPath}` });
  try {
    const configs = await client.execute(
      'SELECT id, server_id, source_kind, source_path FROM backup_configs ORDER BY id'
    );
    expect(configs.rows.map((r) => [r.id, r.server_id, r.source_kind, r.source_path])).toEqual(
      [1, 2, 3].map((i) => [`c${i}`, 's1', 'server', `/src${i}`])
    );
    const history = await client.execute('SELECT COUNT(*) AS c FROM backup_history');
    expect(Number(history.rows[0]!.c)).toBe(6);
    const left = await client.execute(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'backup_configs_new'"
    );
    expect(Number(left.rows[0]!.c)).toBe(0);
    expect((await client.execute('PRAGMA foreign_key_check')).rows).toHaveLength(0);
    const configColumns = (
      await client.execute('PRAGMA table_info(backup_configs)')
    ).rows.map((row) => row.name);
    expect(configColumns).toContain('include_paths');
    expect((await client.execute('PRAGMA integrity_check')).rows[0]!.integrity_check).toBe('ok');
  } finally {
    client.close();
  }
}

describe('migration killed half-way', () => {
  test('a kill after any statement is finished by the next start', async () => {
    const dbPath = await oldDatabase('live.db');
    const images: string[] = [];
    // The files on disk after each statement are what a SIGKILL there leaves.
    await migrate(dbPath, async () => {
      const image = path.join(dir, `image-${images.length}.db`);
      await fs.copyFile(dbPath, image);
      await fs.copyFile(`${dbPath}-wal`, `${image}-wal`).catch(() => undefined);
      images.push(image);
    });
    await expectComplete(dbPath);
    expect(images.length).toBeGreaterThan(50);

    for (const image of images) {
      await migrate(image);
      await expectComplete(image);
      await fs.rm(image, { force: true });
    }
  }, 120_000);

  const leftovers: Array<[string, string[]]> = [
    ['before the copy', [LEFTOVER]],
    ['before the DROP', [LEFTOVER, COPY]],
    ['between DROP and RENAME', [LEFTOVER, COPY, 'DROP TABLE backup_configs']],
    [
      'between DROP and RENAME, then started again',
      [LEFTOVER, COPY, 'DROP TABLE backup_configs', OLD_CONFIGS],
    ],
    [
      'with a row that exists only in the leftover table',
      [LEFTOVER, COPY, "DELETE FROM backup_configs WHERE id = 'c2'"],
    ],
  ];
  for (const [index, [label, statements]] of leftovers.entries()) {
    test(`recovers a database an older version left ${label}`, async () => {
      const dbPath = await oldDatabase(`old-${index}.db`, statements);
      await migrate(dbPath);
      await expectComplete(dbPath);
      await migrate(dbPath);
      await expectComplete(dbPath);
    });
  }
});
