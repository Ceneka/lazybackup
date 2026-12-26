/**
 * Load a PostgreSQL / MySQL / MariaDB dump into a live server.
 *
 * Two passes over the input: the first proves the archive is complete and
 * collects what must be known in advance (nothing has touched the target yet);
 * the second streams the filtered SQL into the client.
 *
 * PostgreSQL loads inside one transaction whose `COMMIT` is the last thing in
 * the stream and is only written after the whole input was read without error.
 * An interrupted, cancelled or truncated load therefore never commits.
 * MySQL/MariaDB commit every DDL statement: a failure there says plainly that
 * the target is partially restored.
 */
import { randomBytes } from 'crypto';
import { pipeline, type Readable } from 'stream';
import { createGunzip, createGzip } from 'zlib';
import {
  openRestoreInput,
  restoreInputLabel,
  type RestoreArtifactInput,
} from '@/lib/backup/restore-input';
import {
  analyzeSqlDump,
  createRestoreSqlFilter,
  type SqlDumpAnalysis,
} from './sql-dump-filter';

export type LoadConnection = {
  engine: 'postgres' | 'mysql' | 'mariadb';
  database: string;
};

export type LoadQueryResult = { stdout: string; stderr: string; code: number };

export type LoadSqlDumpOptions = {
  conn: LoadConnection;
  input: RestoreArtifactInput;
  /** Compress the SQL for the transport (remote command starts with `gzip -dc`). */
  compress: boolean;
  /** Feed `sql` into the client; rejects unless every stage succeeded. */
  load: (sql: Readable, label: string) => Promise<{ stderr: string }>;
  /** Run a statement on the same server over a second connection. */
  query: (sql: string, signal: AbortSignal) => Promise<LoadQueryResult>;
  signal?: AbortSignal;
  /** State of the target after a failure or cancel, for the restore log. */
  onLog?: (line: string) => void;
};

const QUERY_TIMEOUT_MS = 15_000;
const CONNECTION_ID_RE = /lazybackup-connection=(\d+)\r?\n?/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function tryQuery(
  options: Pick<LoadSqlDumpOptions, 'query'>,
  sql: string,
  signal?: AbortSignal
): Promise<string | null> {
  const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
  try {
    const result = await options.query(
      sql,
      signal ? AbortSignal.any([signal, timeout]) : timeout
    );
    return result.code === 0 ? result.stdout.trim() : null;
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Refuse dumps that cannot load, before anything on the target changed. */
async function assertLoadable(
  options: LoadSqlDumpOptions,
  analysis: SqlDumpAnalysis
): Promise<void> {
  const { conn, signal } = options;
  if (analysis.rawBytes === 0) {
    throw new Error('the dump is empty; the target database was not changed');
  }
  if (conn.engine === 'postgres') {
    if (analysis.unfinishedCopy) {
      throw new Error(
        'the dump ends in the middle of a table (it was cut when it was made); the target database was not changed'
      );
    }
    return;
  }
  const settings = await tryQuery(
    options,
    'SELECT VERSION(), @@GLOBAL.max_allowed_packet',
    signal
  );
  const [version = '', packet = ''] = (settings ?? '').split('\t');
  if (
    analysis.generatedColumnInserts.length > 0 &&
    /^-- (?:MariaDB dump|MySQL dump .*MariaDB)/m.test(analysis.header) &&
    version &&
    !/mariadb/i.test(version)
  ) {
    throw new Error(
      `this dump was made by MariaDB's mysqldump and holds values for generated columns (table ${analysis.generatedColumnInserts[0]}), which MySQL ${version} refuses. The target database was not changed. Load it into a MariaDB server, or make a new backup with MySQL's own mysqldump (for example the Docker client of the MySQL container).`
    );
  }
  const limit = Number(packet);
  // A statement travels as one packet: a command byte plus the text.
  if (Number.isSafeInteger(limit) && limit > 0 && analysis.maxStatementBytes + 1 > limit) {
    const needed = Math.ceil((analysis.maxStatementBytes + 1024) / (1024 * 1024));
    throw new Error(
      `one row of this dump needs a ${analysis.maxStatementBytes}-byte statement, but the server accepts at most ${limit} bytes (max_allowed_packet). The target database was not changed. Raise it and retry, for example: SET GLOBAL max_allowed_packet = ${needed * 1024 * 1024};`
    );
  }
}

/** The client never got as far as running a statement (it prints its id first). */
function neverConnected(message: string): boolean {
  if (CONNECTION_ID_RE.test(message) || / at line \d+/.test(message)) return false;
  return (
    /ERROR (?:1040|1044|1045|1049|1130|1698|2002|2003|2005|2026|2058|2059|2061)\b/.test(message) ||
    /not found|No such container|is not running|unknown (?:option|variable)/i.test(message)
  );
}

function postgresHint(message: string): string {
  if (/cannot drop .* because other objects depend on it/i.test(message)) {
    return ' Objects created after this backup depend on tables or types it replaces: drop those objects first, or restore into another, empty database.';
  }
  if (/DROP SUBSCRIPTION/i.test(message)) {
    return ' The dump contains a logical replication subscription, which PostgreSQL cannot replace inside a transaction: drop the subscription on the target first, then retry.';
  }
  return '';
}

/**
 * End the PostgreSQL session of a stopped load and wait until it is gone. True
 * when a session was still open, so its transaction cannot have been committed
 * (psql disconnects right after `COMMIT`).
 */
async function endPostgresSession(
  options: LoadSqlDumpOptions,
  applicationName: string
): Promise<boolean> {
  const sql = `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = '${applicationName}'`;
  let ended = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const left = await tryQuery(options, sql);
    if (left === null || left === '0') break;
    ended = true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return ended;
}

/** Stream the dump into the target. Rejects with a message that states its state. */
export async function loadSqlDump(options: LoadSqlDumpOptions): Promise<{ stderr: string }> {
  const { conn, input, signal } = options;
  const dialect = conn.engine === 'postgres' ? 'postgres' : 'mysql';
  let analysis: SqlDumpAnalysis;
  try {
    analysis = await analyzeSqlDump(input, dialect, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`archive failed the gzip integrity check: ${messageOf(error)}`);
  }
  await assertLoadable(options, analysis);
  signal?.throwIfAborted();

  const applicationName = `lazybackup-restore-${randomBytes(8).toString('hex')}`;
  const filter = createRestoreSqlFilter(
    dialect === 'postgres'
      ? {
          dialect,
          attachedIndexes: analysis.attachedIndexes,
          prefix: `SET application_name = '${applicationName}';\nBEGIN;\n`,
          suffix: '\nCOMMIT;\n',
        }
      : {
          dialect,
          prefix: "SELECT CONCAT('lazybackup-connection=', CONNECTION_ID());\n",
        }
  );
  const stages = [
    openRestoreInput(input, signal),
    createGunzip(),
    filter,
    ...(options.compress ? [createGzip({ level: 1 })] : []),
  ];
  // An error or abort upstream destroys the last stage: it never ends normally,
  // so the client side is killed instead of seeing a clean end of input.
  const sql = pipeline(stages, () => {}) as unknown as Readable;

  try {
    const result = await options.load(sql, restoreInputLabel(input));
    return { stderr: result.stderr.replace(CONNECTION_ID_RE, '') };
  } catch (error) {
    sql.destroy();
    const raw = messageOf(error);
    const message = raw.replace(CONNECTION_ID_RE, '').trim();
    const stopped = Boolean(signal?.aborted);
    const log = (line: string) => options.onLog?.(line);

    if (dialect === 'postgres') {
      // A statement error ends psql before COMMIT. Anything else can leave the
      // server working on a statement whose client is gone.
      const statementError = /\bERROR:/.test(message);
      const ended = !statementError && (await endPostgresSession(options, applicationName));
      const state =
        statementError || ended || !filter.completed
          ? 'PostgreSQL rolled the restore back; the target database was not changed.'
          : 'The connection was lost while the restore was being committed; check the target database: it holds either its previous content or the complete backup.';
      if (stopped) {
        log(state);
        signal!.throwIfAborted();
      }
      throw new Error(`${message}\n${state}${postgresHint(message)}`);
    }

    const connectionId = CONNECTION_ID_RE.exec(raw)?.[1];
    // Without this the server finishes the statement it was running.
    if (stopped && connectionId) await tryQuery(options, `KILL ${connectionId}`);
    const state = neverConnected(raw)
      ? 'The target database was not changed.'
      : `The database ${conn.database} on the target is PARTIALLY RESTORED: MySQL/MariaDB cannot roll back a restore, so tables already loaded were replaced and the rest is missing or old. Restore a backup completely before using it.`;
    if (stopped) {
      log(state);
      signal!.throwIfAborted();
    }
    throw new Error(`${message}\n${state}`);
  }
}
