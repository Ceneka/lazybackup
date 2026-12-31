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
  /**
   * Run a statement on the same server over a second connection. `database`
   * selects another database (`null`: none selected, MySQL maintenance); omit
   * it for the target database.
   */
  query: (
    sql: string,
    signal: AbortSignal,
    database?: string | null
  ) => Promise<LoadQueryResult>;
  signal?: AbortSignal;
  /** State of the target after a failure or cancel, for the restore log. */
  onLog?: (line: string) => void;
  /**
   * Create the target database when it is missing, only after pass 1 verified
   * the dump. Postgres uses the postgres/template1 maintenance database;
   * MySQL/MariaDB runs CREATE DATABASE IF NOT EXISTS.
   */
  createDatabase?: boolean;
};

export type LoadSqlDumpResult = { stderr: string; notes: string[] };

const QUERY_TIMEOUT_MS = 15_000;
const CONNECTION_ID_RE = /lazybackup-connection=(\d+)\r?\n?/;
const COULD_NOT_CONNECT = 'Could not connect. Nothing was changed.';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quotePgIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteMysqlIdent(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function firstFailureLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.find((line) => /^(?:ERROR|FATAL|psql:|mysql:|mariadb:|docker:)/i.test(line)) ??
    lines[0] ??
    'connection failed'
  );
}

async function tryQuery(
  options: Pick<LoadSqlDumpOptions, 'query'>,
  sql: string,
  signal?: AbortSignal,
  database?: string | null
): Promise<string | null> {
  const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
  try {
    const result = await options.query(
      sql,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
      database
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
    signal,
    null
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

const POSTGRES_MID_SESSION_FATAL_RE =
  /\bFATAL:\s+(?:terminating connection|the database system is (?:shutting down|in recovery mode|starting up)|server closed the connection|could not receive data|invalid length of startup packet)/i;

/** True for a psql/libpq failure to establish the connection at all. */
function isPostgresConnectFailure(message: string): boolean {
  if (POSTGRES_MID_SESSION_FATAL_RE.test(message)) return false;
  return (
    /\bFATAL:/.test(message) ||
    /psql: error: connection to server at .* failed/i.test(message) ||
    /could not connect to server|could not translate host name/i.test(message) ||
    /connection to server .* failed: (?:connection refused|no such file or directory|timeout expired)/i.test(
      message
    )
  );
}

function postgresConnectFailureHint(message: string, conn: LoadConnection): string {
  const missingRole = /role "([^"]+)" does not exist/i.exec(message)?.[1];
  if (missingRole) {
    return ` The PostgreSQL role ${quotePgIdent(missingRole)} does not exist on the target. Create it first, for example: CREATE ROLE ${quotePgIdent(missingRole)} LOGIN PASSWORD '...'; then grant it access to the database. Roles and grants are not part of the dump.`;
  }
  if (/database "([^"]+)" does not exist/i.test(message)) {
    return ` The database ${quotePgIdent(conn.database)} does not exist on the target. Create it first, for example: CREATE DATABASE ${quotePgIdent(conn.database)}; (then grant access to the restore user), or turn on "Create the database if it does not exist".`;
  }
  if (
    /password authentication failed for user/i.test(message) ||
    /no pg_hba\.conf entry/i.test(message) ||
    /role .* is not permitted to log in/i.test(message)
  ) {
    return ' Check the user name and password on the target. If the role does not exist, create it first (for example: CREATE ROLE "app" LOGIN PASSWORD \'...\';). Roles and grants are not part of the dump.';
  }
  if (/too many clients|remaining connection slots/i.test(message)) {
    return ' The server has no free connection slots; close other sessions and retry.';
  }
  return ' Check that the PostgreSQL server is running and reachable, and the user name and password.';
}

function mysqlConnectFailureHint(message: string, conn: LoadConnection): string {
  if (/ERROR 1049|Unknown database/i.test(message)) {
    const name =
      /Unknown database ['`]([^'`]+)['`]/i.exec(message)?.[1] ?? conn.database;
    return ` The database ${quoteMysqlIdent(name)} does not exist on the target. Create it first (for example: CREATE DATABASE ${quoteMysqlIdent(name)};) or turn on "Create the database if it does not exist".`;
  }
  if (/ERROR 1044\b|Access denied for user .* to database/i.test(message)) {
    return ` The user cannot access that database. Ask an administrator to grant it (for example: GRANT ALL ON ${quoteMysqlIdent(conn.database)}.* TO 'user'@'%';). Roles and grants are not part of the dump.`;
  }
  if (/ERROR 1045\b|Access denied for user/i.test(message)) {
    return ` The target refused the user name or password. If the user does not exist there, create it first (for example: CREATE USER 'user'@'%' IDENTIFIED BY '...'; GRANT ALL ON ${quoteMysqlIdent(conn.database)}.* TO 'user'@'%';). Roles and grants are not part of the dump.`;
  }
  if (/No such container|is not running/i.test(message)) {
    return ' Check the container name and that it is running.';
  }
  return ' Check that the MySQL/MariaDB server is running and reachable, and the user name and password.';
}

function postgresCreateError(text: string, conn: LoadConnection): Error {
  const reason = firstFailureLine(text);
  if (/permission denied to create database|must be owner|not authorized/i.test(text)) {
    return new Error(
      `Could not create database ${quotePgIdent(conn.database)}: the user cannot create databases. Nothing was changed. Ask a database administrator to run: CREATE DATABASE ${quotePgIdent(conn.database)}; (then grant access to the restore user), or give the user CREATEDB.`
    );
  }
  const missingRole = /role "([^"]+)" does not exist/i.exec(text)?.[1];
  if (missingRole) {
    return new Error(
      `${COULD_NOT_CONNECT} The PostgreSQL role ${quotePgIdent(missingRole)} does not exist on the target. Create it first, for example: CREATE ROLE ${quotePgIdent(missingRole)} LOGIN PASSWORD '...'; then retry. Roles and grants are not part of the dump.`
    );
  }
  if (isPostgresConnectFailure(text) || /could not connect|connection refused/i.test(text)) {
    return new Error(
      `${COULD_NOT_CONNECT} Could not create database ${quotePgIdent(conn.database)}: ${reason} Check that the PostgreSQL server is running and reachable, and the user name and password.`
    );
  }
  return new Error(
    `Could not create database ${quotePgIdent(conn.database)}: ${reason}. Nothing was changed.`
  );
}

function mysqlCreateError(text: string, conn: LoadConnection): Error {
  const reason = firstFailureLine(text);
  if (
    /ERROR 1044\b|CREATE command denied|ERROR 1227\b|Access denied for user .* to database/i.test(
      text
    )
  ) {
    return new Error(
      `Could not create database ${quoteMysqlIdent(conn.database)}: the user cannot create databases. Nothing was changed. Ask a database administrator to run: CREATE DATABASE ${quoteMysqlIdent(conn.database)}; GRANT ALL ON ${quoteMysqlIdent(conn.database)}.* TO 'user'@'%';`
    );
  }
  if (/ERROR 1045\b|Access denied for user/i.test(text)) {
    return new Error(
      `${COULD_NOT_CONNECT} The target refused the user name or password (${reason}). If the user does not exist there, create it first. Roles and grants are not part of the dump.`
    );
  }
  if (
    /ERROR (?:2002|2003|2005|2006|2013)\b|Can't connect|Lost connection|Server has gone away|No such container|is not running/i.test(
      text
    )
  ) {
    return new Error(
      `${COULD_NOT_CONNECT} Could not create database ${quoteMysqlIdent(conn.database)}: ${reason} Check that the MySQL/MariaDB server is running and reachable.`
    );
  }
  return new Error(
    `Could not create database ${quoteMysqlIdent(conn.database)}: ${reason}. Nothing was changed.`
  );
}

function isPostgresMaintenanceUnavailable(text: string): boolean {
  return /database "postgres" does not exist|permission denied for database "postgres"|not authorized/i.test(
    text
  );
}

const MYSQL_CONNECT_FAILURE_RE =
  /ERROR (?:1040|1044|1045|2002|2003|2005|2006|2013|2058|2059|2061)\b|Can't connect|Lost connection|Server has gone away|Access denied|No such container|is not running|docker: /i;

interface CreatedDatabaseResult {
  created: boolean;
}

/** Create the target database when missing. Call only after pass 1 passed. */
async function ensureDatabase(
  options: LoadSqlDumpOptions,
  signal: AbortSignal | undefined
): Promise<CreatedDatabaseResult> {
  const { conn } = options;
  const run = async (
    sql: string,
    database?: string | null
  ): Promise<LoadQueryResult> => {
    try {
      return await options.query(sql, signal ?? new AbortController().signal, database);
    } catch (error) {
      if (signal?.aborted) throw error;
      return { stdout: '', stderr: messageOf(error), code: 1 };
    }
  };

  if (conn.engine === 'postgres') {
    const checkSql = `SELECT 1 FROM pg_database WHERE datname = ${sqlStringLiteral(conn.database)}`;
    const createSql = `CREATE DATABASE ${quotePgIdent(conn.database)}`;
    let lastText = '';
    for (const maintenance of ['postgres', 'template1']) {
      const check = await run(checkSql, maintenance);
      if (check.code === 0) {
        if (check.stdout.trim().split(/\s+/).includes('1')) return { created: false };
        const created = await run(createSql, maintenance);
        if (created.code === 0) return { created: true };
        const text = `${created.stderr}\n${created.stdout}`;
        if (/already exists/i.test(text)) return { created: false };
        throw postgresCreateError(text, conn);
      }
      const checkText = `${check.stderr}\n${check.stdout}`;
      if (isPostgresMaintenanceUnavailable(checkText)) {
        lastText = checkText;
        continue;
      }
      if (isPostgresConnectFailure(checkText) || /could not connect|connection refused/i.test(checkText)) {
        throw postgresCreateError(checkText, conn);
      }
      const created = await run(createSql, maintenance);
      if (created.code === 0) return { created: true };
      const text = `${created.stderr}\n${created.stdout}`;
      if (/already exists/i.test(text)) return { created: false };
      throw postgresCreateError(text, conn);
    }
    throw postgresCreateError(lastText, conn);
  }

  const check = await run(
    `SELECT 1 FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ${sqlStringLiteral(conn.database)}`,
    null
  );
  if (check.code === 0 && check.stdout.trim().split(/\s+/).includes('1')) {
    return { created: false };
  }
  const checkText = `${check.stderr}\n${check.stdout}`;
  if (check.code !== 0 && MYSQL_CONNECT_FAILURE_RE.test(checkText)) {
    throw mysqlCreateError(checkText, conn);
  }
  const created = await run(
    `CREATE DATABASE IF NOT EXISTS ${quoteMysqlIdent(conn.database)}`,
    null
  );
  if (created.code === 0) return { created: true };
  throw mysqlCreateError(`${created.stderr}\n${created.stdout}`, conn);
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
export async function loadSqlDump(
  options: LoadSqlDumpOptions
): Promise<LoadSqlDumpResult> {
  const { conn, input, signal } = options;
  const dialect = conn.engine === 'postgres' ? 'postgres' : 'mysql';
  const databaseLabel =
    conn.engine === 'postgres'
      ? quotePgIdent(conn.database)
      : quoteMysqlIdent(conn.database);
  let analysis: SqlDumpAnalysis;
  try {
    analysis = await analyzeSqlDump(input, dialect, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(`archive failed the gzip integrity check: ${messageOf(error)}`);
  }
  await assertLoadable(options, analysis);
  signal?.throwIfAborted();

  const notes: string[] = [];
  let createdDatabase = false;
  if (options.createDatabase) {
    const ensured = await ensureDatabase(options, signal);
    signal?.throwIfAborted();
    if (ensured.created) createdDatabase = true;
    const note = ensured.created
      ? `Created database ${databaseLabel} on the target.`
      : `Database ${databaseLabel} already exists on the target; restoring into it.`;
    notes.push(note);
    options.onLog?.(note);
  }
  const createdNote = createdDatabase
    ? ` The database ${databaseLabel} was created by this restore and was not dropped.`
    : '';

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
    return { stderr: result.stderr.replace(CONNECTION_ID_RE, ''), notes };
  } catch (error) {
    sql.destroy();
    const raw = messageOf(error);
    const message = raw.replace(CONNECTION_ID_RE, '').trim();
    const stopped = Boolean(signal?.aborted);
    const log = (line: string) => options.onLog?.(line);

    if (dialect === 'postgres') {
      if (isPostgresConnectFailure(message)) {
        const state = `${COULD_NOT_CONNECT}${postgresConnectFailureHint(message, conn)}${createdNote}`;
        if (stopped) {
          log(state);
          signal!.throwIfAborted();
        }
        throw new Error(`${message}\n${state}`);
      }
      // A statement error ends psql before COMMIT. Anything else can leave the
      // server working on a statement whose client is gone.
      const statementError = /\bERROR:/.test(message);
      const ended = !statementError && (await endPostgresSession(options, applicationName));
      const state = `${
        statementError || ended || !filter.completed
          ? 'PostgreSQL rolled the restore back; the target database was not changed.'
          : 'The connection was lost while the restore was being committed; check the target database: it holds either its previous content or the complete backup.'
      }${createdNote}`;
      if (stopped) {
        log(state);
        signal!.throwIfAborted();
      }
      throw new Error(`${message}\n${state}${postgresHint(message)}`);
    }

    const connectionId = CONNECTION_ID_RE.exec(raw)?.[1];
    // Without this the server finishes the statement it was running.
    if (stopped && connectionId) await tryQuery(options, `KILL ${connectionId}`);
    const state = `${
      neverConnected(raw)
        ? `${COULD_NOT_CONNECT}${mysqlConnectFailureHint(raw, conn)}`
        : `The database ${conn.database} on the target is PARTIALLY RESTORED: MySQL/MariaDB cannot roll back a restore, so tables already loaded were replaced and the rest is missing or old. Restore a backup completely before using it.`
    }${createdNote}`;
    if (stopped) {
      log(state);
      signal!.throwIfAborted();
    }
    throw new Error(`${message}\n${state}`);
  }
}
