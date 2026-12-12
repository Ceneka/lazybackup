import { sql, type SQL } from 'drizzle-orm';

/**
 * How long SQLite waits for a lock before failing with SQLITE_BUSY.
 *
 * `busy_timeout` is per connection, and `@libsql/client` runs a small pool of
 * them (up to 20 by default), so the authoritative setting is the `timeout`
 * option passed to `createClient` in `./index.ts`: libsql applies it to every
 * connection it opens. The startup PRAGMA below covers the connection that
 * runs the migration and is kept as a belt-and-braces default.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export type SqlResultLike = {
  rows: ReadonlyArray<Record<string, unknown>>;
};

export type SqlRunner = (query: SQL) => Promise<SqlResultLike>;

/**
 * True for local SQLite files (`file:…` or a bare path). Remote libsql/http
 * URLs and in-memory databases get no file pragmas: WAL needs a database file,
 * and `:memory:` databases already vanish with the process.
 */
export function isLocalFileDatabaseUrl(databaseUrl: string): boolean {
  const raw = databaseUrl.trim();
  if (!raw) return false;
  // libsql://, http(s):// and ws(s):// clients reject local SQLite pragmas.
  if (/^(?:libsql|https?|wss?):\/\//i.test(raw)) return false;

  const withoutScheme = raw.startsWith('file:') ? raw.slice('file:'.length) : raw;
  if (!withoutScheme) return false;
  if (withoutScheme.startsWith(':memory:')) return false;
  if (/(?:^|[?&])mode=memory(?:[&#]|$)/i.test(withoutScheme)) return false;
  return true;
}

/**
 * Put a local database in WAL mode with a sane busy timeout and NORMAL
 * synchronous writes. Idempotent; called at startup before migrations.
 *
 * `journal_mode=WAL` is persisted in the database header, so it applies to
 * every connection. `synchronous` is per connection: connections opened later
 * by the pool keep SQLite's FULL default, which is slower but still safe.
 */
export async function applySqliteRuntimePragmas(
  run: SqlRunner,
  databaseUrl = process.env.DATABASE_URL || 'file:./data.db'
): Promise<{ applied: boolean; journalMode: string | null }> {
  if (!isLocalFileDatabaseUrl(databaseUrl)) {
    return { applied: false, journalMode: null };
  }

  // sql.raw: PRAGMA values are constants and some SQLite builds are picky
  // about bound parameters in PRAGMA statements.
  const journal = await run(sql.raw('PRAGMA journal_mode = WAL'));
  const journalMode =
    String(journal.rows[0]?.journal_mode ?? '').toLowerCase() || null;
  if (journalMode !== 'wal') {
    console.warn(
      `SQLite could not switch to WAL (journal_mode=${journalMode ?? 'unknown'}); continuing without it`
    );
  }
  await run(sql.raw(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`));
  await run(sql.raw('PRAGMA synchronous = NORMAL'));
  return { applied: true, journalMode };
}

/** Read back the runtime pragmas (tests, doctor-style diagnostics). */
export async function readSqliteRuntimePragmas(run: SqlRunner): Promise<{
  journalMode: string | null;
  busyTimeout: number | null;
  synchronous: number | null;
}> {
  const journal = await run(sql.raw('PRAGMA journal_mode'));
  const busy = await run(sql.raw('PRAGMA busy_timeout'));
  const sync = await run(sql.raw('PRAGMA synchronous'));

  const journalValue = journal.rows[0]?.journal_mode;
  const busyValue = Number(busy.rows[0]?.timeout);
  const syncValue = Number(sync.rows[0]?.synchronous);
  return {
    journalMode:
      typeof journalValue === 'string' ? journalValue.toLowerCase() : null,
    busyTimeout: Number.isFinite(busyValue) ? busyValue : null,
    synchronous: Number.isFinite(syncValue) ? syncValue : null,
  };
}
