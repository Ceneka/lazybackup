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

/** Creation order from the `-<YYYYMMDD-HHmmss>[-<n>].db` tail of the name. */
function snapshotOrder(name: string): { stamp: string; index: number } | null {
  const match = /-(\d{8}-\d{6})(?:-(\d+))?\.db$/.exec(name);
  return match ? { stamp: match[1]!, index: Number(match[2] ?? 1) } : null;
}

/**
 * Oldest-to-newest snapshot names for this database, by creation time. The
 * name starts with the app version, so sorting names would put `0.10.0` before
 * `0.8.1` and prune the snapshot that was just written. Names without a stamp
 * use the file's mtime.
 */
export async function listPreMigrationSnapshots(dbPath: string): Promise<string[]> {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.pre-`;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const entries: Array<{ name: string; stamp: string; index: number }> = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.db')) continue;
    let order = snapshotOrder(name);
    if (!order) {
      const st = await fs.stat(path.join(dir, name)).catch(() => null);
      order = { stamp: formatSnapshotTimestamp(st?.mtime ?? new Date(0)), index: 1 };
    }
    entries.push({ name, ...order });
  }
  return entries
    .sort(
      (a, b) =>
        a.stamp.localeCompare(b.stamp) || a.index - b.index || a.name.localeCompare(b.name)
    )
    .map((entry) => entry.name);
}

async function removeSnapshotFiles(filePath: string): Promise<void> {
  for (const suffix of ['', ...SNAPSHOT_SIDECARS]) {
    await fs.rm(`${filePath}${suffix}`, { force: true }).catch(() => undefined);
  }
}

/**
 * Delete every snapshot but the newest `keep` (and their sidecars). Names in
 * `protect` are never deleted, whatever their age.
 */
export async function prunePreMigrationSnapshots(
  dbPath: string,
  keep = PRE_MIGRATION_SNAPSHOT_KEEP,
  protect: readonly string[] = []
): Promise<string[]> {
  const snapshots = await listPreMigrationSnapshots(dbPath);
  const stale = (
    keep <= 0 ? snapshots : snapshots.slice(0, Math.max(0, snapshots.length - keep))
  ).filter((name) => !protect.includes(name));

  for (const name of stale) {
    await removeSnapshotFiles(path.join(path.dirname(dbPath), name));
  }
  return stale;
}

/**
 * The first snapshot of an upgrade that has not completed yet. A migration that
 * keeps failing writes one snapshot per start; the first one is the only copy
 * from before anything was touched, so it must not rotate out.
 */
export const MIGRATION_ATTEMPT_KEY = 'schemaMigrationAttempt';

type MigrationAttempt = { to: string; first: string; at: number };

async function readMigrationAttempt(
  run: SqlRunner,
  appVersion: string
): Promise<MigrationAttempt | null> {
  try {
    const result = await run(sql`
      SELECT key, value, updated_at FROM settings
      WHERE key IN (${MIGRATION_ATTEMPT_KEY}, ${SCHEMA_APP_VERSION_KEY})
    `);
    const row = result.rows.find((r) => r.key === MIGRATION_ATTEMPT_KEY);
    const marker = result.rows.find((r) => r.key === SCHEMA_APP_VERSION_KEY);
    if (typeof row?.value !== 'string') return null;
    const parsed = JSON.parse(row.value) as Partial<MigrationAttempt>;
    if (
      parsed.to !== appVersion ||
      typeof parsed.first !== 'string' ||
      typeof parsed.at !== 'number'
    ) {
      return null;
    }
    // A version that migrated fine after the attempt (a downgrade) ends it.
    if (marker && Number(marker.updated_at) >= parsed.at) return null;
    return parsed as MigrationAttempt;
  } catch {
    return null;
  }
}

async function writeMigrationAttempt(run: SqlRunner, attempt: MigrationAttempt): Promise<void> {
  await run(sql`
    INSERT INTO settings (id, key, value)
    VALUES (${randomUUID()}, ${MIGRATION_ATTEMPT_KEY}, ${JSON.stringify(attempt)})
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()
  `).catch(() => undefined); // no settings table yet: nothing to remember it in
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
}

const PARTIAL_SUFFIX = '.partial';

/** Partial snapshots left by a start that was killed while writing one. */
async function removeStalePartials(dbPath: string): Promise<void> {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.pre-`;
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (name.startsWith(prefix) && /\.db\.partial(?:-wal|-shm|-journal)?$/.test(name)) {
      await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
    }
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
  /** Test seam for the copy fallback. */
  copyDatabase?: (dbPath: string, targetPath: string) => Promise<void>;
  /** Snapshot names pruning must keep. */
  protect?: readonly string[];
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

  // Written under another name and renamed when complete: a full disk or a kill
  // must not leave a truncated file that looks like a snapshot.
  const partialPath = `${targetPath}${PARTIAL_SUFFIX}`;
  let fallback = false;
  try {
    await removeStalePartials(dbPath);
    try {
      await vacuumInto(partialPath);
    } catch (error) {
      fallback = true;
      await removeSnapshotFiles(partialPath);
      await (options.copyDatabase ?? copyDatabaseWithSidecars)(dbPath, partialPath);
      const reason = error instanceof Error ? error.message : String(error);
      log(
        `⚠️ VACUUM INTO snapshot failed (${reason}); copied database files with their WAL sidecars instead`
      );
    }
    // Sidecars first: the main file's name is what makes it a snapshot.
    for (const suffix of ['-wal', '-shm', '']) {
      await chmodOwnerOnly(`${partialPath}${suffix}`);
      await fs.rename(`${partialPath}${suffix}`, `${targetPath}${suffix}`).catch((error) => {
        if (suffix && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
        throw error;
      });
    }
  } catch (error) {
    await removeSnapshotFiles(partialPath);
    await removeSnapshotFiles(targetPath);
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not copy the database before upgrading it (${reason}). Nothing was changed. ` +
        `Free some space in ${path.dirname(dbPath)} (it needs about the size of the database) and restart.`,
      { cause: error }
    );
  }

  const written = path.basename(targetPath);
  await prunePreMigrationSnapshots(dbPath, options.keep, [
    written,
    ...(options.protect ?? []),
  ]);
  log(
    `💾 Pre-migration database snapshot: ${targetPath}${fallback ? ' (copy fallback)' : ''}`
  );
  return { path: targetPath, fallback };
}

/**
 * Snapshots of earlier retries of the same failing upgrade: each start adds
 * one, and they must not push out the first one or those of older versions.
 */
async function removeRetrySnapshots(
  dbPath: string,
  attempt: MigrationAttempt
): Promise<void> {
  const names = await listPreMigrationSnapshots(dbPath);
  const firstIndex = names.indexOf(attempt.first);
  if (firstIndex < 0) return;
  const prefix = `${path.basename(dbPath)}.pre-${safeVersion(attempt.to)}-`;
  for (const name of names.slice(firstIndex + 1)) {
    if (name.startsWith(prefix)) {
      await removeSnapshotFiles(path.join(path.dirname(dbPath), name));
    }
  }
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

  const dbPath = resolveSqliteFilePath(databaseUrl);
  const attempt = await readMigrationAttempt(options.run, appVersion);
  if (attempt) await removeRetrySnapshots(dbPath, attempt);
  const snapshot = await createPreMigrationSnapshot({
    run: options.run,
    dbPath,
    protect: attempt ? [attempt.first] : [],
    appVersion,
    now: options.now,
    keep: options.keep,
    vacuumInto: options.vacuumInto,
    log: options.log,
  });
  if (!attempt) {
    await writeMigrationAttempt(options.run, {
      to: appVersion,
      first: path.basename(snapshot.path),
      at: Math.floor(Date.now() / 1000) + 1,
    });
  }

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
    await run(sql`DELETE FROM settings WHERE key = ${MIGRATION_ATTEMPT_KEY}`);
    return true;
  } catch (error) {
    console.warn('Could not record the schema app version marker:', error);
    return false;
  }
}
