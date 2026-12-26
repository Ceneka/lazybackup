import fs from 'fs/promises';
import path from 'path';
import { Database } from 'bun:sqlite';
import type { BroConfig } from './config';
import { dbPath, objectsDir } from './config';

let db: Database | null = null;

/**
 * Schema migrations, applied in order and tracked with PRAGMA user_version.
 * Never edit a shipped step; append a new one instead.
 */
const MIGRATIONS: Array<(db: Database) => void> = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS objects (
        key TEXT PRIMARY KEY NOT NULL,
        size INTEGER NOT NULL,
        mtime TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS own_folders (
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        source_path TEXT NOT NULL UNIQUE,
        keep_versions INTEGER NOT NULL DEFAULT 3,
        schedule_kind TEXT NOT NULL DEFAULT 'daily',
        schedule_value TEXT NOT NULL DEFAULT '03:00',
        enabled INTEGER NOT NULL DEFAULT 1,
        next_due_at TEXT,
        last_run_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS own_versions (
        id TEXT PRIMARY KEY NOT NULL,
        folder_id TEXT NOT NULL REFERENCES own_folders(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed', 'deleting')),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        plain_bytes INTEGER,
        cipher_bytes INTEGER,
        part_count INTEGER NOT NULL DEFAULT 0,
        tar_sha256 TEXT,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS own_versions_folder ON own_versions (folder_id, started_at);
      CREATE TABLE IF NOT EXISTS own_parts (
        version_id TEXT NOT NULL REFERENCES own_versions(id) ON DELETE CASCADE,
        n INTEGER NOT NULL,
        key TEXT NOT NULL,
        plain_bytes INTEGER NOT NULL,
        cipher_bytes INTEGER NOT NULL,
        sha256_cipher TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        PRIMARY KEY (version_id, n)
      );
    `);
  },
  (db) => {
    // NULL = written by a LazyBro that did not record it.
    db.exec(`
      ALTER TABLE own_versions ADD COLUMN file_count INTEGER;
      ALTER TABLE own_versions ADD COLUMN unreadable_count INTEGER;
      ALTER TABLE own_folders ADD COLUMN last_error_code TEXT;
      ALTER TABLE own_folders ADD COLUMN last_warning TEXT;
    `);
  },
];

export function migrateDb(db: Database): void {
  const row = db.query('PRAGMA user_version').get() as { user_version: number };
  const current = Number(row.user_version || 0);
  for (let version = current; version < MIGRATIONS.length; version += 1) {
    db.transaction(() => {
      MIGRATIONS[version]!(db);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
}

export function getDb(cfg: BroConfig): Database {
  if (db) return db;
  const next = new Database(dbPath(cfg));
  next.exec('PRAGMA foreign_keys = ON');
  migrateDb(next);
  db = next;
  return db;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

export function upsertObject(
  cfg: BroConfig,
  key: string,
  size: number,
  mtime: string
): void {
  getDb(cfg)
    .query(
      `INSERT INTO objects (key, size, mtime) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET size = excluded.size, mtime = excluded.mtime`
    )
    .run(key, size, mtime);
}

export function removeObject(cfg: BroConfig, key: string): void {
  getDb(cfg).query(`DELETE FROM objects WHERE key = ?`).run(key);
}

export function getObject(
  cfg: BroConfig,
  key: string
): { key: string; size: number; mtime: string } | null {
  const row = getDb(cfg)
    .query(`SELECT key, size, mtime FROM objects WHERE key = ?`)
    .get(key) as { key: string; size: number; mtime: string } | null;
  return row ?? null;
}

export function listObjects(
  cfg: BroConfig
): Array<{ key: string; size: number; mtime: string }> {
  return getDb(cfg)
    .query(`SELECT key, size, mtime FROM objects ORDER BY key`)
    .all() as Array<{ key: string; size: number; mtime: string }>;
}

export function usedBytes(cfg: BroConfig): number {
  const row = getDb(cfg).query(`SELECT COALESCE(SUM(size), 0) AS s FROM objects`).get() as {
    s: number;
  };
  return Number(row.s || 0);
}

/** Hard cap on object rows/files in one LazyBro share (inode DoS guard). */
export const MAX_BRO_OBJECTS = 100_000;

export function objectCount(cfg: BroConfig): number {
  const row = getDb(cfg).query(`SELECT COUNT(*) AS n FROM objects`).get() as { n: number };
  return Number(row.n || 0);
}

export function objectFilePath(cfg: BroConfig, key: string): string {
  const safe = key.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!safe || safe.includes('..')) throw new Error('Invalid object key');
  const root = path.resolve(objectsDir(cfg));
  const dest = path.resolve(root, safe);
  if (dest !== root && !dest.startsWith(root + path.sep)) {
    throw new Error('Invalid object key');
  }
  return dest;
}

export async function unlinkObject(cfg: BroConfig, key: string): Promise<void> {
  const dest = objectFilePath(cfg, key);
  await fs.unlink(dest).catch(() => {});
  removeObject(cfg, key);
}

/**
 * Unpair: drop every tracked object file and its row. Only files recorded in
 * the DB are removed, so an unrelated file that happened to live under
 * `shareDir/objects` is never deleted. The friend's own files elsewhere are
 * untouched.
 */
export async function deleteAllObjects(
  cfg: BroConfig
): Promise<{ count: number; bytes: number }> {
  const rows = listObjects(cfg);
  let bytes = 0;
  for (const row of rows) {
    bytes += row.size;
    try {
      await fs.unlink(objectFilePath(cfg, row.key));
    } catch {
      /* already gone or invalid key; drop the row anyway */
    }
  }
  getDb(cfg).query(`DELETE FROM objects`).run();
  await fs.mkdir(objectsDir(cfg), { recursive: true, mode: 0o700 }).catch(() => {});
  return { count: rows.length, bytes };
}
