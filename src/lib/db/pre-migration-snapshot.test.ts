import { afterAll, describe, expect, test } from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { sql, type SQL } from 'drizzle-orm';
import {
  createPreMigrationSnapshot,
  formatSnapshotTimestamp,
  listPreMigrationSnapshots,
  maybeSnapshotBeforeMigration,
  prunePreMigrationSnapshots,
  readSchemaAppVersion,
  recordSchemaAppVersion,
  SCHEMA_APP_VERSION_KEY,
} from './pre-migration-snapshot';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-pre-migration-'));

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const FIXED_NOW = new Date('2026-12-12T10:20:30.000Z');

type TestDatabase = {
  dbPath: string;
  client: ReturnType<typeof createClient>;
  db: ReturnType<typeof drizzle>;
};

async function openDatabase(name: string, withTables = true): Promise<TestDatabase> {
  const dbPath = path.join(dir, name);
  const client = createClient({ url: `file:${dbPath}` });
  const db = drizzle(client);
  if (withTables) {
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS settings (
        id text PRIMARY KEY NOT NULL,
        key text UNIQUE NOT NULL,
        value text,
        created_at integer NOT NULL DEFAULT (unixepoch()),
        updated_at integer NOT NULL DEFAULT (unixepoch())
      )
    `);
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS widgets (
        id text PRIMARY KEY NOT NULL,
        label text NOT NULL
      )
    `);
    await db.run(sql`INSERT INTO widgets (id, label) VALUES ('w1', 'kept')`);
  }
  return { dbPath, client, db };
}

async function markVersion(database: TestDatabase, version: string): Promise<void> {
  await database.db.run(
    sql`INSERT INTO settings (id, key, value) VALUES ('marker', ${SCHEMA_APP_VERSION_KEY}, ${version})`
  );
}

describe('formatSnapshotTimestamp', () => {
  test('uses a UTC YYYYMMDD-HHmmss stamp', () => {
    expect(formatSnapshotTimestamp(FIXED_NOW)).toBe('20261212-102030');
  });
});

describe('maybeSnapshotBeforeMigration', () => {
  test('snapshots an existing database when the app version changed', async () => {
    const database = await openDatabase('upgrade.db');
    try {
      await markVersion(database, '0.6.0');

      const result = await maybeSnapshotBeforeMigration({
        run: (query) => database.db.run(query),
        databaseUrl: `file:${database.dbPath}`,
        appVersion: '0.7.0',
        now: FIXED_NOW,
        log: () => undefined,
      });

      expect(result.reason).toBe('snapshot');
      expect(result.previousVersion).toBe('0.6.0');
      expect(result.fallback).toBe(false);
      expect(result.snapshotPath).toBe(
        `${database.dbPath}.pre-0.7.0-20261212-102030.db`
      );

      const stat = await fs.stat(result.snapshotPath!);
      expect(stat.mode & 0o777).toBe(0o600);

      // The snapshot is a usable database with the data copied.
      const snapshotClient = createClient({ url: `file:${result.snapshotPath}` });
      try {
        const rows = await snapshotClient.execute('SELECT label FROM widgets');
        expect(rows.rows.map((row) => row.label)).toEqual(['kept']);
      } finally {
        snapshotClient.close();
      }
    } finally {
      database.client.close();
    }
  });

  test('does not snapshot when the marker matches the app version', async () => {
    const database = await openDatabase('same-version.db');
    try {
      await markVersion(database, '0.7.0');
      const result = await maybeSnapshotBeforeMigration({
        run: (query) => database.db.run(query),
        databaseUrl: `file:${database.dbPath}`,
        appVersion: '0.7.0',
        now: FIXED_NOW,
        log: () => undefined,
      });
      expect(result).toEqual({
        snapshotPath: null,
        previousVersion: '0.7.0',
        reason: 'up-to-date',
        fallback: false,
      });
      expect(await listPreMigrationSnapshots(database.dbPath)).toEqual([]);
    } finally {
      database.client.close();
    }
  });

  test('never snapshots a brand-new empty database', async () => {
    const database = await openDatabase('brand-new.db', false);
    try {
      const result = await maybeSnapshotBeforeMigration({
        run: (query) => database.db.run(query),
        databaseUrl: `file:${database.dbPath}`,
        appVersion: '0.7.0',
        now: FIXED_NOW,
        log: () => undefined,
      });
      expect(result.reason).toBe('new-database');
      expect(result.snapshotPath).toBeNull();
      expect(await listPreMigrationSnapshots(database.dbPath)).toEqual([]);
    } finally {
      database.client.close();
    }
  });

  test('ignores remote and in-memory database URLs', async () => {
    let called = false;
    const run = async () => {
      called = true;
      return { rows: [] };
    };
    for (const databaseUrl of ['file::memory:', 'libsql://example.turso.io']) {
      const result = await maybeSnapshotBeforeMigration({
        run,
        databaseUrl,
        appVersion: '0.7.0',
      });
      expect(result.reason).toBe('not-file-database');
      expect(result.snapshotPath).toBeNull();
    }
    expect(called).toBe(false);
  });

  test('falls back to copying db + -wal + -shm when VACUUM INTO fails', async () => {
    const database = await openDatabase('fallback.db');
    try {
      await markVersion(database, '0.6.0');
      await database.db.run(sql`PRAGMA journal_mode = WAL`);
      await database.db.run(sql`INSERT INTO widgets (id, label) VALUES ('w2', 'wal')`);
      await fs.access(`${database.dbPath}-wal`);

      const logs: string[] = [];
      const result = await maybeSnapshotBeforeMigration({
        run: (query) => database.db.run(query),
        databaseUrl: `file:${database.dbPath}`,
        appVersion: '0.7.0',
        now: FIXED_NOW,
        vacuumInto: async () => {
          throw new Error('vacuum unavailable');
        },
        log: (line) => logs.push(line),
      });

      expect(result.reason).toBe('snapshot');
      expect(result.fallback).toBe(true);
      const snapshotPath = result.snapshotPath!;
      expect(await fs.readFile(snapshotPath)).toEqual(
        await fs.readFile(database.dbPath)
      );
      expect(await fs.readFile(`${snapshotPath}-wal`)).toEqual(
        await fs.readFile(`${database.dbPath}-wal`)
      );
      expect((await fs.stat(snapshotPath)).mode & 0o777).toBe(0o600);
      expect(logs.some((line) => line.includes('copy fallback'))).toBe(true);
    } finally {
      database.client.close();
    }
  });
});

describe('prunePreMigrationSnapshots', () => {
  test('keeps only the newest three snapshots and their sidecars', async () => {
    const database = await openDatabase('prune.db');
    try {
      const names = [
        'prune.db.pre-0.1.0-20260101-000000.db',
        'prune.db.pre-0.2.0-20260201-000000.db',
        'prune.db.pre-0.3.0-20260301-000000.db',
        'prune.db.pre-0.4.0-20260401-000000.db',
        'prune.db.pre-0.5.0-20260501-000000.db',
      ];
      for (const name of names) {
        await fs.writeFile(path.join(dir, name), 'snapshot');
      }
      await fs.writeFile(path.join(dir, `${names[0]!}-wal`), 'sidecar');

      const removed = await prunePreMigrationSnapshots(database.dbPath, 3);

      expect(removed).toEqual(names.slice(0, 2));
      expect(await listPreMigrationSnapshots(database.dbPath)).toEqual(
        names.slice(2)
      );
      await expect(
        fs.access(path.join(dir, `${names[0]!}-wal`))
      ).rejects.toThrow();
    } finally {
      database.client.close();
    }
  });

  test('createPreMigrationSnapshot prunes older snapshots', async () => {
    const database = await openDatabase('prune-on-create.db');
    try {
      for (const stamp of ['20260101-000000', '20260201-000000', '20260301-000000']) {
        await fs.writeFile(
          path.join(dir, `prune-on-create.db.pre-0.1.0-${stamp}.db`),
          'old'
        );
      }

      const snapshot = await createPreMigrationSnapshot({
        run: (query) => database.db.run(query),
        dbPath: database.dbPath,
        appVersion: '0.7.0',
        now: FIXED_NOW,
        log: () => undefined,
      });

      const snapshots = await listPreMigrationSnapshots(database.dbPath);
      expect(snapshots).toHaveLength(3);
      expect(snapshots).toContain(path.basename(snapshot.path));
      expect(snapshots).not.toContain(
        'prune-on-create.db.pre-0.1.0-20260101-000000.db'
      );
    } finally {
      database.client.close();
    }
  });
});

describe('schema app version marker', () => {
  test('records and updates one settings row', async () => {
    const database = await openDatabase('marker.db');
    try {
      const run = (query: SQL) => database.db.run(query);

      expect(await recordSchemaAppVersion(run, '0.7.0')).toBe(true);
      expect(await readSchemaAppVersion(run)).toBe('0.7.0');

      expect(await recordSchemaAppVersion(run, '0.8.0')).toBe(true);
      expect(await readSchemaAppVersion(run)).toBe('0.8.0');

      const rows = await database.db.run(
        sql`SELECT COUNT(*) AS count FROM settings WHERE key = ${SCHEMA_APP_VERSION_KEY}`
      );
      expect(Number(rows.rows[0]?.count)).toBe(1);
    } finally {
      database.client.close();
    }
  });
});
