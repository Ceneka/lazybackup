import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { sql } from 'drizzle-orm';
import { APP_VERSION } from '@/lib/app-version';
import { isLocalFileDatabaseUrl, type SqlRunner } from './pragmas';
import { resolveSqliteFilePath } from './sqlite-path';

/**
 * Settings key with the app version whose migrations last completed. When it
 * differs from the running app version, the next startup snapshots the
 * database before running migrations.
 */
export const SCHEMA_APP_VERSION_KEY = 'schemaAppVersion';

/** How many pre-migration snapshots are kept next to the database. */
export const PRE_MIGRATION_SNAPSHOT_KEEP = 3;

const SNAPSHOT_SIDECARS = ['-wal', '-shm', '-journal'] as const;

export type PreMigrationSnapshotReason =
  | 'not-file-database'
  | 'new-database'
  | 'up-to-date'
  | 'snapshot';

export type PreMigrationSnapshotOutcome = {
  snapshotPath: string | null;
  previousVersion: string | null;
  reason: PreMigrationSnapshotReason;
  /** `true` when VACUUM INTO failed and the database files were copied. */
  fallback: boolean;
};

type SnapshotOptions = {
  run: SqlRunner;
  databaseUrl?: string;
  appVersion?: string;
  now?: Date;
  keep?: number;
  /** Test seam: defaults to `VACUUM INTO '<target>'` on the live connection. */
  vacuumInto?: (targetPath: string) => Promise<void>;
  log?: (line: string) => void;
};

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** `YYYYMMDD-HHmmss` in UTC, matching the snapshot file name contract. */
export function formatSnapshotTimestamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso
    .slice(11, 19)
    .replace(/:/g, '')}`;
}

function safeVersion(appVersion: string): string {
  return appVersion.trim().replace(/[^A-Za-z0-9._-]+/g, '-') || 'unknown';
}

/** Oldest-to-newest snapshot names for this database, sorted by file name. */
export async function listPreMigrationSnapshots(dbPath: string): Promise<string[]> {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.pre-`;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith('.db'))
    .sort();
}

/** Delete every snapshot but the newest `keep` (and their sidecars). */
export async function prunePreMigrationSnapshots(
  dbPath: string,
  keep = PRE_MIGRATION_SNAPSHOT_KEEP
): Promise<string[]> {
  const snapshots = await listPreMigrationSnapshots(dbPath);
  const stale =
    keep <= 0 ? snapshots : snapshots.slice(0, Math.max(0, snapshots.length - keep));

  for (const name of stale) {
    for (const suffix of ['', ...SNAPSHOT_SIDECARS]) {
      await fs
        .rm(path.join(path.dirname(dbPath), `${name}${suffix}`), { force: true })
        .catch(() => undefined);
    }
  }
  return stale;
}

/**
 * Read the last app version that completed migrations. Missing settings table
 * (very old databases) means "unknown" — the caller snapshots if there is data.
 */
export async function readSchemaAppVersion(
  run: SqlRunner
): Promise<string | null> {
  try {
    const result = await run(
      sql`SELECT value FROM settings WHERE key = ${SCHEMA_APP_VERSION_KEY} LIMIT 1`
    );
    const value = result.rows[0]?.value;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

/** Any user table means this is an existing database, not a brand-new file. */
async function hasUserTables(run: SqlRunner): Promise<boolean> {
  const result = await run(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`
  );
  return result.rows.length > 0;
}

async function chmodOwnerOnly(filePath: string): Promise<void> {
  try {
    await fs.chmod(filePath, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    console.warn(`Could not restrict snapshot permissions on ${filePath}:`, error);
  }
}

/**
 * Fallback when VACUUM INTO cannot run: copy the main file plus the WAL
 * sidecars. Less consistent than VACUUM INTO for a live database, but keeps
 * committed frames instead of silently taking a stale main file.
 */
async function copyDatabaseWithSidecars(
  dbPath: string,
  targetPath: string
): Promise<void> {
  await fs.copyFile(dbPath, targetPath);
  for (const suffix of SNAPSHOT_SIDECARS.slice(0, 2)) {
    try {
      await fs.copyFile(`${dbPath}${suffix}`, `${targetPath}${suffix}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
  }
  for (const file of [targetPath, `${targetPath}-wal`, `${targetPath}-shm`]) {
    await chmodOwnerOnly(file);
  }
}

/**
 * Write one consistent snapshot next to the database:
 * `<db>.pre-<version>-<YYYYMMDD-HHmmss>.db`, owner-only, then prune to the
 * newest `keep`. VACUUM INTO is used first; copying db + -wal + -shm is the
 * fallback.
 */
export async function createPreMigrationSnapshot(options: {
  run: SqlRunner;
  dbPath: string;
  appVersion?: string;
  now?: Date;
  keep?: number;
  vacuumInto?: (targetPath: string) => Promise<void>;
  log?: (line: string) => void;
}): Promise<{ path: string; fallback: boolean }> {
  const appVersion = options.appVersion ?? APP_VERSION;
  const now = options.now ?? new Date();
  const log = options.log ?? console.log;
  const dbPath = options.dbPath;
  const base = `${dbPath}.pre-${safeVersion(appVersion)}-${formatSnapshotTimestamp(now)}`;

  let targetPath = `${base}.db`;
  for (let index = 2; await exists(targetPath); index += 1) {
    targetPath = `${base}-${index}.db`;
  }

  const vacuumInto =
    options.vacuumInto ??
    (async (target: string) => {
      await options.run(sql`VACUUM INTO ${target}`);
    });

  let fallback = false;
  try {
    await vacuumInto(targetPath);
  } catch (error) {
    fallback = true;
    await fs.rm(targetPath, { force: true }).catch(() => undefined);
    await copyDatabaseWithSidecars(dbPath, targetPath);
    const reason = error instanceof Error ? error.message : String(error);
    log(
      `⚠️ VACUUM INTO snapshot failed (${reason}); copied database files with their WAL sidecars instead`
    );
  }

  await chmodOwnerOnly(targetPath);
  await prunePreMigrationSnapshots(dbPath, options.keep);
  log(
    `💾 Pre-migration database snapshot: ${targetPath}${fallback ? ' (copy fallback)' : ''}`
  );
  return { path: targetPath, fallback };
}

/**
 * Snapshot before migrations when this is a local file database that already
 * has tables and whose last migrated app version differs from `appVersion`.
 * Brand-new databases (no tables) and unchanged versions are left untouched.
 */
export async function maybeSnapshotBeforeMigration(
  options: SnapshotOptions
): Promise<PreMigrationSnapshotOutcome> {
  const databaseUrl =
    options.databaseUrl ?? process.env.DATABASE_URL ?? 'file:./data.db';
  const appVersion = options.appVersion ?? APP_VERSION;

  if (!isLocalFileDatabaseUrl(databaseUrl)) {
    return {
      snapshotPath: null,
      previousVersion: null,
      reason: 'not-file-database',
      fallback: false,
    };
  }

  const previousVersion = await readSchemaAppVersion(options.run);
  if (previousVersion === appVersion) {
    return {
      snapshotPath: null,
      previousVersion,
      reason: 'up-to-date',
      fallback: false,
    };
  }

  if (!(await hasUserTables(options.run))) {
    return {
      snapshotPath: null,
      previousVersion,
      reason: 'new-database',
      fallback: false,
    };
  }

  const snapshot = await createPreMigrationSnapshot({
    run: options.run,
    dbPath: resolveSqliteFilePath(databaseUrl),
    appVersion,
    now: options.now,
    keep: options.keep,
    vacuumInto: options.vacuumInto,
    log: options.log,
  });

  return {
    snapshotPath: snapshot.path,
    previousVersion,
    reason: 'snapshot',
    fallback: snapshot.fallback,
  };
}

/**
 * Record the app version whose migrations completed. Best-effort: a failure
 * only means the next boot writes another snapshot.
 */
export async function recordSchemaAppVersion(
  run: SqlRunner,
  appVersion = APP_VERSION
): Promise<boolean> {
  try {
    await run(sql`
      INSERT INTO settings (id, key, value)
      VALUES (${randomUUID()}, ${SCHEMA_APP_VERSION_KEY}, ${appVersion})
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = unixepoch()
    `);
    return true;
  } catch (error) {
    console.warn('Could not record the schema app version marker:', error);
    return false;
  }
}
