import { shellSingleQuote } from '@/lib/ssh/rsync';
import {
  streamCommandOutputToStream,
  streamFileToCommandInput,
  streamFileToRemoteCommand,
  streamRemoteCommandToFile,
  streamRemoteCommandToStream,
  type SshCommandTarget,
  type StreamSpawn,
} from '@/lib/ssh/stream-command';
import { DOCKER_VOLUME_NAME_RE } from '@/lib/docker/volumes';
import { stripChunkManifestSuffix } from '@/lib/dedup/suffix';
import {
  restoreInputStreamOptions,
  verifyGzipRestoreInput,
  type RestoreArtifactInput,
  type RestoreArtifactStreamInput,
} from '@/lib/backup/restore-input';
import {
  ArchiveSelfTestError,
  createArtifactInspector,
  inspectArtifactFile,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { spawn, execFile, type ChildProcess } from 'child_process';
import { constants as fsConstants, createReadStream, createWriteStream } from 'fs';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { finished, pipeline } from 'stream/promises';
import { Transform, type Writable } from 'stream';
import { promisify } from 'util';
import { createGzip } from 'zlib';
import type { SshSession } from '@/lib/ssh/session';

const execFileAsync = promisify(execFile);

const REMOTE_STANDARD_PATH =
  'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"';

export type DbEngine = 'postgres' | 'mysql' | 'mariadb' | 'sqlite';
export type DbClient = 'native' | 'docker';

export type DatabaseConnection = {
  engine: DbEngine;
  client: DbClient;
  container?: string | null;
  host?: string | null;
  port?: number | null;
  user: string;
  password?: string | null;
  database: string;
};

export const DB_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_$-]*$/;

export function defaultPortForEngine(engine: DbEngine): number {
  if (engine === 'postgres') return 5432;
  if (engine === 'sqlite') return 0;
  return 3306;
}

export function resolveDbPort(conn: DatabaseConnection): number {
  return conn.port && conn.port > 0 ? conn.port : defaultPortForEngine(conn.engine);
}

export function assertValidDatabaseName(name: string): void {
  if (!DB_NAME_RE.test(name)) {
    throw new Error(`Invalid database name: ${name}. Names must match ${DB_NAME_RE}`);
  }
}

export function assertValidSqlitePath(dbPath: string): void {
  const t = dbPath.trim();
  if (!t) {
    throw new Error('SQLite database path is required');
  }
  if (/[\r\n\0]/.test(t)) {
    throw new Error('Invalid SQLite database path');
  }
  const parts = t.split(/[/\\]/);
  if (parts.includes('..')) {
    throw new Error('SQLite database path must not contain ..');
  }
}

export function isSqliteEngine(engine: string | null | undefined): boolean {
  return engine === 'sqlite';
}

export function assertValidContainerName(name: string): void {
  if (!DOCKER_VOLUME_NAME_RE.test(name)) {
    throw new Error(`Invalid Docker container name: ${name}`);
  }
}

function passwordEnvName(engine: DbEngine): 'PGPASSWORD' | 'MYSQL_PWD' {
  return engine === 'postgres' ? 'PGPASSWORD' : 'MYSQL_PWD';
}

function assertSafeSecret(password: string): void {
  if (/[\r\n\0]/.test(password)) {
    throw new Error('Database password contains invalid characters');
  }
}

/** libpq pgpass: hostname:port:database:username:password */
export function buildPgpassContents(conn: DatabaseConnection): string {
  const password = conn.password ?? '';
  assertSafeSecret(password);
  const escaped = password.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  return `*:*:${conn.database}:${conn.user}:${escaped}\n`;
}

/** MySQL/MariaDB defaults file used via --defaults-extra-file (not argv password). */
export function buildMysqlDefaultsContents(conn: DatabaseConnection): string {
  const password = conn.password ?? '';
  assertSafeSecret(password);
  const escaped = password.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `[client]\npassword="${escaped}"\n`;
}

export function passwordFileContents(conn: DatabaseConnection): string {
  if (conn.client === 'docker' || conn.engine === 'postgres') {
    if (conn.client === 'docker') {
      assertSafeSecret(conn.password ?? '');
      return `${conn.password ?? ''}\n`;
    }
    return buildPgpassContents(conn);
  }
  return buildMysqlDefaultsContents(conn);
}

function dumpBinary(engine: DbEngine): string {
  if (engine === 'postgres') return 'pg_dump';
  if (engine === 'mariadb') return 'mariadb-dump';
  return 'mysqldump';
}

function clientBinary(engine: DbEngine): string {
  if (engine === 'postgres') return 'psql';
  if (engine === 'mariadb') return 'mariadb';
  return 'mysql';
}

/** Host as seen by the dump client (native binary, or from inside the docker container). */
function effectiveHost(conn: DatabaseConnection): string {
  return (conn.host || '127.0.0.1').trim() || '127.0.0.1';
}

export type DumpOptions = {
  /**
   * MySQL/MariaDB only: add `--events`. The caller probes `SHOW EVENTS` first
   * because `--events` requires the EVENT privilege and would otherwise fail a
   * dump that works today.
   */
  includeEvents?: boolean;
};

function mysqlDumpFlags(includeEvents: boolean): string[] {
  return [
    '--single-transaction',
    '--routines',
    '--triggers',
    ...(includeEvents ? ['--events'] : []),
  ];
}

/** pg_dump / mysqldump argv (no env, no gzip). */
export function buildDumpArgv(conn: DatabaseConnection, options?: DumpOptions): string[] {
  if (conn.engine === 'sqlite') {
    throw new Error('SQLite dumps use buildPackSqliteCommand, not pg_dump argv');
  }
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  const user = conn.user;
  const db = conn.database;

  if (conn.engine === 'postgres') {
    return [
      dumpBinary(conn.engine),
      '-h',
      host,
      '-p',
      String(port),
      '-U',
      user,
      '-d',
      db,
      '--no-owner',
      '--no-acl',
      // Restoring in place over a non-empty database fails on existing objects
      // under ON_ERROR_STOP; the dump must drop them first. IF EXISTS keeps an
      // empty target database restorable too.
      '--clean',
      '--if-exists',
    ];
  }

  return [
    dumpBinary(conn.engine),
    '-h',
    host,
    '-P',
    String(port),
    '-u',
    user,
    ...mysqlDumpFlags(Boolean(options?.includeEvents)),
    db,
  ];
}

/** Quoted remote-shell dump command (no password). */
export function buildDumpArgs(conn: DatabaseConnection, options?: DumpOptions): string {
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  const user = conn.user;
  const db = conn.database;

  if (conn.engine === 'postgres') {
    return [
      dumpBinary(conn.engine),
      `-h ${shellSingleQuote(host)}`,
      `-p ${port}`,
      `-U ${shellSingleQuote(user)}`,
      `-d ${shellSingleQuote(db)}`,
      '--no-owner --no-acl --clean --if-exists',
    ].join(' ');
  }

  return [
    dumpBinary(conn.engine),
    `-h ${shellSingleQuote(host)}`,
    `-P ${port}`,
    `-u ${shellSingleQuote(user)}`,
    mysqlDumpFlags(Boolean(options?.includeEvents)).join(' '),
    shellSingleQuote(db),
  ].join(' ');
}

/**
 * MySQL/MariaDB dumps carry `DEFINER=`user`@`host`` clauses for triggers,
 * procedures and views. Restoring them as a non-superuser fails with
 * ERROR 1227 even when the user owns the target database, and the client
 * aborts halfway through (partial restore). Strip the clauses on the way
 * into the client so restored objects belong to the restoring user.
 *
 * Covered dump forms:
 *   CREATE DEFINER=`root`@`localhost` PROCEDURE ...
 *   /*!50017 DEFINER=`root`@`localhost`*\/ /*!50003 TRIGGER ...
 *   /*!50013 DEFINER=`root`@`localhost` SQL SECURITY DEFINER *\/
 * The version comment number varies between dump versions, so match any.
 * POSIX BRE keeps this portable to BusyBox sed on Alpine hosts.
 */
export const MYSQL_DEFINER_STRIP_SED_EXPRESSIONS: readonly string[] = [
  's#/\\*![0-9][0-9]* DEFINER=`[^`]*`@`[^`]*` *SQL SECURITY DEFINER *\\*/##g',
  's#/\\*![0-9][0-9]* DEFINER=`[^`]*`@`[^`]*` *\\*/##g',
  // Plain CREATE/ALTER DEFINER clauses are scoped to lines that start with
  // CREATE/ALTER so DEFINER-looking text inside INSERT data is left alone.
  '/^CREATE/s#DEFINER=`[^`]*`@`[^`]*`##g',
  '/^ALTER/s#DEFINER=`[^`]*`@`[^`]*`##g',
];

/** `sed -e … | ` stage used between gunzip and the MySQL/MariaDB client. */
export function buildMysqlDefinerStripCommand(): string {
  return [
    'sed',
    ...MYSQL_DEFINER_STRIP_SED_EXPRESSIONS.flatMap((expression) => [
      '-e',
      shellSingleQuote(expression),
    ]),
  ].join(' ');
}

/** MySQL/MariaDB `SHOW EVENTS` statement used to check EVENT access before a dump. */
export function buildMysqlEventsProbeQuery(database: string): string {
  assertValidDatabaseName(database);
  return `SHOW EVENTS FROM \`${database}\``;
}

/** Native local argv for the events probe (password via MYSQL_PWD env, never argv). */
export function buildMysqlEventsProbeArgv(conn: DatabaseConnection): string[] {
  if (conn.engine !== 'mysql' && conn.engine !== 'mariadb') {
    throw new Error('Events probing is only for MySQL/MariaDB');
  }
  assertValidDatabaseName(conn.database);
  return [
    clientBinary(conn.engine),
    '-h',
    effectiveHost(conn),
    '-P',
    String(resolveDbPort(conn)),
    '-u',
    conn.user,
    '-N',
    '-e',
    buildMysqlEventsProbeQuery(conn.database),
    conn.database,
  ];
}

/**
 * Quoted shell command for the events probe (remote SSH or local docker exec).
 * The password never appears in the command: native uses a chmod-600 defaults
 * file, docker forwards MYSQL_PWD from the docker CLI environment.
 */
export function buildMysqlEventsProbeCommand(
  conn: DatabaseConnection,
  options?: { passwordFile?: string }
): string {
  if (conn.engine !== 'mysql' && conn.engine !== 'mariadb') {
    throw new Error('Events probing is only for MySQL/MariaDB');
  }
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  const user = conn.user;
  const passwordFile = options?.passwordFile;
  let args = [
    clientBinary(conn.engine),
    `-h ${shellSingleQuote(host)}`,
    `-P ${port}`,
    `-u ${shellSingleQuote(user)}`,
    '-N',
    '-e',
    shellSingleQuote(buildMysqlEventsProbeQuery(conn.database)),
    shellSingleQuote(conn.database),
  ].join(' ');

  if (conn.client === 'docker') {
    const container = requireContainer(conn);
    const envFlag = passwordFile ? dockerPasswordEnvFlag(conn.engine) : '';
    const envPrefix = passwordFile
      ? `${dockerPasswordPrefix(conn.engine, passwordFile)} `
      : '';
    return `${envPrefix}${REMOTE_STANDARD_PATH} docker exec ${envFlag} ${shellSingleQuote(container)} ${args}`.replace(
      /  +/g,
      ' '
    ).trim();
  }

  if (passwordFile) {
    const bin = clientBinary(conn.engine);
    args = args.replace(
      bin,
      `${bin} --defaults-extra-file=${shellSingleQuote(passwordFile)}`
    );
  }
  return `${REMOTE_STANDARD_PATH} ${args}`;
}

export type MysqlEventsProbeResult = {
  includeEvents: boolean;
  /** One clear WARNING line when the probe failed (null when events can be dumped). */
  warning: string | null;
};

function oneLineProbeReason(error: unknown, result?: { code?: number | null; stdout?: string; stderr?: string }): string {
  let reason = '';
  if (result) {
    const lines = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    reason = lines[0] ?? `exit ${result.code ?? 'unknown'}`;
  } else if (error instanceof Error) {
    reason = error.message.split(/\r?\n/, 1)[0]?.trim() || error.name || 'probe failed';
  } else {
    reason = String(error || 'probe failed');
  }
  reason = reason.replace(/\s+/g, ' ').trim();
  return reason.length > 180 ? `${reason.slice(0, 179)}…` : reason;
}

/**
 * Warning line for a MySQL/MariaDB dump without scheduled events. One line so
 * it fits the run log cleanly and names the GRANT needed to include them.
 */
export function formatMysqlEventsWarning(
  conn: Pick<DatabaseConnection, 'database' | 'user'>,
  reason: string
): string {
  const clean = reason.replace(/\s+/g, ' ').trim() || 'probe failed';
  const user = conn.user || '<user>';
  return `WARNING: MySQL/MariaDB scheduled events were not included in this dump because SHOW EVENTS failed (${clean}). Grant the EVENT privilege (for example: GRANT EVENT ON \`${conn.database}\`.* TO '${user}'@'%') to include events in future dumps.`;
}

function mysqlEventsProbeFailed(
  conn: DatabaseConnection,
  reason: string
): MysqlEventsProbeResult {
  return {
    includeEvents: false,
    warning: formatMysqlEventsWarning(conn, reason),
  };
}

/**
 * Probe `SHOW EVENTS` with the same client/credentials/host as the dump. Never
 * throws for a probe failure (except cancellation): returns `includeEvents:
 * false` plus a warning instead so the dump still runs as before.
 */
export async function probeMysqlEventsLocal(
  conn: DatabaseConnection,
  options?: { signal?: AbortSignal }
): Promise<MysqlEventsProbeResult> {
  if (conn.engine === 'mysql' || conn.engine === 'mariadb') {
    try {
      options?.signal?.throwIfAborted();
      const result =
        conn.client === 'docker'
          ? await withLocalPasswordFile(conn, async (passwordFile) =>
              runArgv(
                ['/bin/sh', '-c', buildMysqlEventsProbeCommand(conn, { passwordFile })],
                { ...process.env },
                undefined,
                options?.signal
              )
            )
          : await runArgv(
              buildMysqlEventsProbeArgv(conn),
              localPasswordEnv(conn),
              undefined,
              options?.signal
            );
      if (result.code === 0) {
        return { includeEvents: true, warning: null };
      }
      return mysqlEventsProbeFailed(conn, oneLineProbeReason(null, result));
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      return mysqlEventsProbeFailed(conn, oneLineProbeReason(error));
    }
  }
  return { includeEvents: false, warning: null };
}

/**
 * Remote `SHOW EVENTS` probe over the control SSH session. Uses the remote
 * chmod-600 password file mechanism (never argv). Never fails the run.
 */
export async function probeMysqlEventsRemote(options: {
  ssh: SshSession;
  conn: DatabaseConnection;
  signal?: AbortSignal;
}): Promise<MysqlEventsProbeResult> {
  const { ssh, conn } = options;
  if (conn.engine !== 'mysql' && conn.engine !== 'mariadb') {
    return { includeEvents: false, warning: null };
  }
  try {
    options.signal?.throwIfAborted();
    const result = await withRemotePasswordFile(ssh, conn, async (passwordFile) => {
      const command = buildMysqlEventsProbeCommand(conn, { passwordFile });
      return ssh.execCommand(
        command,
        options.signal ? { signal: options.signal } : undefined
      );
    });
    // An unknown exit status is not proof of access: `--events` without the
    // privilege would fail the whole dump.
    if (result.code === 0) {
      return { includeEvents: true, warning: null };
    }
    return mysqlEventsProbeFailed(conn, oneLineProbeReason(null, result));
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return mysqlEventsProbeFailed(conn, oneLineProbeReason(error));
  }
}

/** psql / mysql client that reads SQL from stdin. */
export function buildRestoreClientArgs(conn: DatabaseConnection): string {
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  const user = conn.user;
  const db = conn.database;

  if (conn.engine === 'postgres') {
    return [
      clientBinary(conn.engine),
      `-h ${shellSingleQuote(host)}`,
      `-p ${port}`,
      `-U ${shellSingleQuote(user)}`,
      `-d ${shellSingleQuote(db)}`,
      '-v ON_ERROR_STOP=1',
      '--single-transaction',
    ].join(' ');
  }

  return [
    clientBinary(conn.engine),
    `-h ${shellSingleQuote(host)}`,
    `-P ${port}`,
    `-u ${shellSingleQuote(user)}`,
    shellSingleQuote(db),
  ].join(' ');
}

/** SELECT 1 probe via client CLI. */
export function buildTestClientArgs(conn: DatabaseConnection): string {
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  const user = conn.user;
  const db = conn.database;

  if (conn.engine === 'postgres') {
    return [
      clientBinary(conn.engine),
      `-h ${shellSingleQuote(host)}`,
      `-p ${port}`,
      `-U ${shellSingleQuote(user)}`,
      `-d ${shellSingleQuote(db)}`,
      '-tAc',
      shellSingleQuote('SELECT 1'),
    ].join(' ');
  }

  return [
    clientBinary(conn.engine),
    `-h ${shellSingleQuote(host)}`,
    `-P ${port}`,
    `-u ${shellSingleQuote(user)}`,
    `-N -e`,
    shellSingleQuote('SELECT 1'),
    shellSingleQuote(db),
  ].join(' ');
}

function requireContainer(conn: DatabaseConnection): string {
  const container = conn.container?.trim();
  if (!container) {
    throw new Error('Container name is required for docker client mode');
  }
  assertValidContainerName(container);
  return container;
}

/**
 * `docker exec -e NAME` (no `=value`) forwards the variable from the docker
 * CLI's own environment. Keep the value out of argv: `ps` is world-readable,
 * `/proc/<pid>/environ` is only readable by the process owner (and root).
 */
function dockerPasswordEnvFlag(engine: DbEngine): string {
  return `-e ${passwordEnvName(engine)}`;
}

/** Export the password into the docker CLI env from the chmod-600 file. */
function dockerPasswordPrefix(engine: DbEngine, passwordFile: string): string {
  return `${passwordEnvName(engine)}="$(cat ${shellSingleQuote(passwordFile)})"`;
}

function nativePasswordPrefix(conn: DatabaseConnection, passwordFile: string): string {
  if (conn.engine === 'postgres') {
    return `PGPASSFILE=${shellSingleQuote(passwordFile)}`;
  }
  return '';
}

function withMysqlDefaultsFile(dumpArgs: string, passwordFile: string, engine: DbEngine): string {
  const bin = dumpBinary(engine);
  return dumpArgs.replace(
    bin,
    `${bin} --defaults-extra-file=${shellSingleQuote(passwordFile)}`
  );
}

/**
 * Pipe `dumpPart` through gzip while still failing when the dump itself failed.
 *
 * A plain `dump | gzip > out` reports gzip's status: a dump that dies after
 * writing a few lines (bad password, missing table, killed process) still leaves
 * a valid gzip and the backup would be recorded as a success. Capture the
 * dump's exit code in a temp file, then require both stages to succeed.
 *
 * `redirect` is either ` > '<archive>'` (dump to a file on this host) or empty
 * (dump to stdout, streamed over SSH by the caller). The status file holds one
 * byte, so streaming still needs no meaningful space on the source.
 */
function buildGzipDumpPipeline(dumpPart: string, redirect: string): string {
  return [
    'status=$(mktemp /tmp/lazybackup-dbstatus-XXXXXX) || exit 1',
    `{ ${dumpPart}; echo $? > "$status"; } | gzip${redirect}`,
    'gz=$?',
    'ec=$(cat "$status" 2>/dev/null || echo 1)',
    'rm -f "$status"',
    '[ "$ec" -eq 0 ] && [ "$gz" -eq 0 ]',
  ].join('; ');
}

/** Dump to archiveFilePath (.sql.gz) on the machine that runs the command. */
export function buildDumpToGzipWithStatus(
  dumpPart: string,
  archiveFilePath: string
): string {
  return buildGzipDumpPipeline(dumpPart, ` > ${shellSingleQuote(archiveFilePath)}`);
}

/** Dump to stdout so the caller can stream the gzip bytes over SSH. */
export function buildDumpToStdoutWithStatus(dumpPart: string): string {
  return buildGzipDumpPipeline(dumpPart, '');
}

/**
 * Dump invocation with the password handled out of argv: a chmod-600 file
 * passed through `PGPASSFILE` / `--defaults-extra-file`, or exported into the
 * docker CLI env from that file.
 */
function buildDumpPart(
  conn: DatabaseConnection,
  passwordFile?: string,
  options?: DumpOptions
): string {
  const dumpArgs = buildDumpArgs(conn, options);

  if (conn.client === 'docker') {
    const container = requireContainer(conn);
    const envFlag = passwordFile ? dockerPasswordEnvFlag(conn.engine) : '';
    const envPrefix = passwordFile
      ? `${dockerPasswordPrefix(conn.engine, passwordFile)} `
      : '';
    return `${envPrefix}docker exec ${envFlag} ${shellSingleQuote(container)} ${dumpArgs}`.replace(
      /  +/g,
      ' '
    );
  }
  if (passwordFile && conn.engine === 'postgres') {
    return `${nativePasswordPrefix(conn, passwordFile)} ${dumpArgs}`;
  }
  if (passwordFile) {
    return withMysqlDefaultsFile(dumpArgs, passwordFile, conn.engine);
  }
  return dumpArgs;
}

/**
 * Host-side command that dumps to archiveFilePath (.sql.gz).
 * Password is never interpolated: pass a chmod-600 file via `passwordFile`.
 */
export function buildPackDatabaseCommand(
  conn: DatabaseConnection,
  archiveFilePath: string,
  options?: { passwordFile?: string; includeEvents?: boolean }
): string {
  if (conn.engine === 'sqlite') {
    return buildPackSqliteCommand(conn.database, archiveFilePath);
  }
  assertValidDatabaseName(conn.database);
  return buildDumpToGzipWithStatus(
    `${REMOTE_STANDARD_PATH} ${buildDumpPart(conn, options?.passwordFile, {
      includeEvents: options?.includeEvents,
    })}`,
    archiveFilePath
  );
}

/**
 * Remote command that writes the dump's gzip stream to stdout. No archive file
 * is created on the source; the caller pipes stdout into a file on this host.
 */
export function buildPackDatabaseStreamCommand(
  conn: DatabaseConnection,
  options?: { passwordFile?: string; includeEvents?: boolean }
): string {
  if (conn.engine === 'sqlite') {
    return buildPackSqliteStreamCommand(conn.database);
  }
  assertValidDatabaseName(conn.database);
  return buildDumpToStdoutWithStatus(
    `${REMOTE_STANDARD_PATH} ${buildDumpPart(conn, options?.passwordFile, {
      includeEvents: options?.includeEvents,
    })}`
  );
}

/**
 * Host-side command that writes the dump's gzip stream to stdout (deduplicated
 * streaming landing on this host). Native clients keep the process PATH (the
 * binaries may live outside the standard dirs); docker exec uses the same
 * standard PATH as the file variant. The exit status covers the dump stage.
 */
export function buildLocalPackDatabaseStreamCommand(
  conn: DatabaseConnection,
  options?: { passwordFile?: string; includeEvents?: boolean }
): string {
  if (conn.engine === 'sqlite') {
    return buildPackSqliteStreamCommand(conn.database);
  }
  assertValidDatabaseName(conn.database);
  const dumpPart = buildDumpPart(conn, options?.passwordFile, {
    includeEvents: options?.includeEvents,
  });
  return buildDumpToStdoutWithStatus(
    conn.client === 'docker' ? `${REMOTE_STANDARD_PATH} ${dumpPart}` : dumpPart
  );
}

/** Client side of a restore: the command that consumes SQL on stdin. */
function buildRestoreClientPart(conn: DatabaseConnection, passwordFile?: string): string {
  let clientArgs = buildRestoreClientArgs(conn);

  if (conn.client === 'docker') {
    const container = requireContainer(conn);
    const envFlag = passwordFile ? dockerPasswordEnvFlag(conn.engine) : '';
    const envPrefix = passwordFile
      ? `${dockerPasswordPrefix(conn.engine, passwordFile)} `
      : '';
    return `${envPrefix}docker exec -i ${envFlag} ${shellSingleQuote(container)} ${clientArgs}`.replace(
      /  +/g,
      ' '
    );
  }
  if (passwordFile && conn.engine === 'postgres') {
    return `${nativePasswordPrefix(conn, passwordFile)} ${clientArgs}`;
  }
  if (passwordFile) {
    const bin = clientBinary(conn.engine);
    clientArgs = clientArgs.replace(
      bin,
      `${bin} --defaults-extra-file=${shellSingleQuote(passwordFile)}`
    );
  }
  return clientArgs;
}

/**
 * `pg_dump` 17+ starts with `SET transaction_timeout = 0;`, a GUC older servers
 * (PG16 and below) reject as unknown. Strip that exact statement while
 * streaming so a new client can produce a dump an older server restores.
 */
export const POSTGRES_TRANSACTION_TIMEOUT_STRIP_SED_EXPRESSION =
  '/^SET transaction_timeout = /d';

export function buildPostgresRestoreFilterCommand(): string {
  return `sed -e ${shellSingleQuote(POSTGRES_TRANSACTION_TIMEOUT_STRIP_SED_EXPRESSION)}`;
}

/** MySQL/MariaDB defuse: strip dumped DEFINER clauses before the client parses them. */
function restoreStreamPrefix(conn: DatabaseConnection): string {
  const filters: string[] = [];
  if (conn.engine === 'postgres') {
    filters.push(buildPostgresRestoreFilterCommand());
  }
  if (conn.engine === 'mysql' || conn.engine === 'mariadb') {
    filters.push(buildMysqlDefinerStripCommand());
  }
  return filters.length > 0 ? `${filters.join(' | ')} | ` : '';
}

export function buildRestoreDatabaseCommand(
  conn: DatabaseConnection,
  archiveFilePath: string,
  options?: { passwordFile?: string }
): string {
  if (conn.engine === 'sqlite') {
    return buildRestoreSqliteCommand(conn.database, archiveFilePath);
  }
  assertValidDatabaseName(conn.database);
  const quotedIn = shellSingleQuote(archiveFilePath);
  const restorePart = buildRestoreClientPart(conn, options?.passwordFile);

  // Verify the whole archive before the client sees a byte: `gzip -dc | client`
  // reports only the client's exit status, so a truncated/corrupt dump would
  // otherwise be restored partially and reported as success.
  return `${REMOTE_STANDARD_PATH} gzip -t ${quotedIn} && gzip -dc ${quotedIn} | ${restoreStreamPrefix(conn)}${restorePart}`;
}

/**
 * Restore from a dump streamed on stdin (no archive file on the target host).
 *
 * `gzip -dc | client` reports only the client's status, and a truncated stream
 * can make the MySQL client exit 0 at EOF. Record the decompressor's status in a
 * one-byte temp file and require both stages to succeed, so a partial restore is
 * never reported as success. PostgreSQL additionally rolls back on error
 * (`ON_ERROR_STOP` + `--single-transaction`).
 */
export function buildRestoreDatabaseStreamCommand(
  conn: DatabaseConnection,
  options?: { passwordFile?: string; expectedRawBytes?: number | null }
): string {
  if (conn.engine === 'sqlite') {
    return buildRestoreSqliteStreamCommand(conn.database, {
      expectedRawBytes: options?.expectedRawBytes,
    });
  }
  assertValidDatabaseName(conn.database);
  const restorePart = buildRestoreClientPart(conn, options?.passwordFile);

  return [
    'status=$(mktemp /tmp/lazybackup-dbstatus-XXXXXX) || exit 1',
    `{ ${REMOTE_STANDARD_PATH} gzip -dc; echo $? > "$status"; } | ${restoreStreamPrefix(conn)}${restorePart}`,
    'client=$?',
    'gz=$(cat "$status" 2>/dev/null || echo 1)',
    'rm -f "$status"',
    '[ "$gz" -eq 0 ] && [ "$client" -eq 0 ]',
  ].join('; ');
}

export function buildDatabaseTestCommand(
  conn: DatabaseConnection,
  options?: { passwordFile?: string }
): string {
  if (conn.engine === 'sqlite') {
    return buildSqliteTestCommand(conn.database);
  }
  assertValidDatabaseName(conn.database);
  let testArgs = buildTestClientArgs(conn);
  const passwordFile = options?.passwordFile;

  if (conn.client === 'docker') {
    const container = requireContainer(conn);
    const envFlag = passwordFile ? dockerPasswordEnvFlag(conn.engine) : '';
    const envPrefix = passwordFile
      ? `${dockerPasswordPrefix(conn.engine, passwordFile)} `
      : '';
    return [
      `${envPrefix}${REMOTE_STANDARD_PATH}`,
      'docker exec',
      envFlag,
      shellSingleQuote(container),
      testArgs,
    ]
      .filter(Boolean)
      .join(' ');
  }

  if (passwordFile && conn.engine === 'postgres') {
    return `${REMOTE_STANDARD_PATH} ${nativePasswordPrefix(conn, passwordFile)} ${testArgs}`;
  }
  if (passwordFile) {
    const bin = clientBinary(conn.engine);
    testArgs = testArgs.replace(
      bin,
      `${bin} --defaults-extra-file=${shellSingleQuote(passwordFile)}`
    );
  }
  return `${REMOTE_STANDARD_PATH} ${testArgs}`;
}

/**
 * Engine family encoded in a landed dump name (`app.sql.gz` vs `app.sqlite.gz`,
 * optionally age-wrapped). Used to refuse restoring a legacy run whose live
 * config was later edited to a different engine.
 */
export function databaseArtifactEngine(
  artifactPath: string
): 'sqlite' | 'server' | null {
  const base = artifactPath.split(/[/\\]/).pop() || '';
  const name = stripChunkManifestSuffix(base).replace(/\.age$/i, '');
  if (/\.sqlite\.gz$/i.test(name)) return 'sqlite';
  if (/\.sql\.gz$/i.test(name)) return 'server';
  return null;
}

export function archiveFileNameForDatabase(
  database: string,
  engine?: DbEngine | null
): string {
  if (engine === 'sqlite') {
    assertValidSqlitePath(database);
    const base = path.basename(database.trim()) || 'database';
    const stem = base.replace(/\.(sqlite3?|db|sqlite\.gz)$/i, '');
    return `${stem || 'database'}.sqlite.gz`;
  }
  assertValidDatabaseName(database);
  return `${database}.sql.gz`;
}

/**
 * One stderr warning (never fatal) when the snapshot dir has less free space
 * than the database file. POSIX/BusyBox tools only; any failing probe skips it.
 */
const SQLITE_SNAPSHOT_SPACE_WARNING =
  'WARNING: low space for the SQLite snapshot: %s has %s MiB free but the database is %s MiB; the backup may fail. Point TMPDIR at a larger disk on that host (for an SSH source, e.g. in /etc/environment).';

function sqliteSnapshotSpaceCheck(quotedDb: string): string {
  return [
    `sz=$({ stat -c %s ${quotedDb} || wc -c < ${quotedDb}; } 2>/dev/null | tr -d ' \t')`,
    `; fk=$(df -Pk "$tdir" 2>/dev/null | awk 'NR==2 {print $4}')`,
    `; if [ -n "$sz" ] && [ -n "$fk" ] && [ "$sz" -eq "$sz" ] 2>/dev/null && [ "$fk" -eq "$fk" ] 2>/dev/null && [ "$fk" -lt $(( (sz + 1023) / 1024 )) ]; then printf ${shellSingleQuote(
      `${SQLITE_SNAPSHOT_SPACE_WARNING}\n`
    )} "$tdir" "$((fk / 1024))" "$((sz / 1048576))" >&2; fi`,
  ].join(' ');
}

/**
 * SQLite pack pipeline. `.backup`/`VACUUM INTO` can only write a file, so a
 * temporary snapshot of the database's size is unavoidable on the source; it
 * goes to `${TMPDIR:-/tmp}` (warned when that looks too small) and is removed
 * on every exit path, including a killed run. The compressed archive itself
 * goes to `redirect` (a file, or stdout when streamed to the LazyBackup host).
 */
function buildPackSqliteScript(dbPath: string, redirect: string): string {
  assertValidSqlitePath(dbPath);
  const quotedDb = shellSingleQuote(dbPath.trim());
  return [
    REMOTE_STANDARD_PATH,
    'tdir="${TMPDIR:-/tmp}" tmp=',
    `; trap '[ -z "$tmp" ] || rm -f "$tmp"; exit 143' HUP INT TERM`,
    `; ${sqliteSnapshotSpaceCheck(quotedDb)}`,
    '; tmp=$(mktemp "$tdir/lazybackup-sqlite-XXXXXX") || exit 1',
    `; if command -v sqlite3 >/dev/null 2>&1; then sqlite3 ${quotedDb} ".backup $tmp"; else echo ${shellSingleQuote(
      'WARNING: sqlite3 is not installed on the source host; falling back to cp of the live SQLite file. The backup can be inconsistent if the database is being written. Install sqlite3 for a consistent snapshot.'
    )} >&2; cp ${quotedDb} "$tmp"; fi`,
    `&& gzip -c "$tmp"${redirect}`,
    '; ec=$?; rm -f "$tmp"; exit $ec',
  ].join(' ');
}

/** Copy or sqlite3 .backup, then gzip to .sqlite.gz. Native only. */
export function buildPackSqliteCommand(dbPath: string, archiveFilePath: string): string {
  return buildPackSqliteScript(dbPath, ` > ${shellSingleQuote(archiveFilePath)}`);
}

/** SQLite snapshot gzipped to stdout for streaming (snapshot temp cleaned up). */
export function buildPackSqliteStreamCommand(dbPath: string): string {
  return buildPackSqliteScript(dbPath, '');
}

/** `VACUUM INTO` statement for a consistent SQLite snapshot (quoting is SQL, not shell). */
export function buildSqliteVacuumIntoStatement(targetPath: string): string {
  const t = targetPath.trim();
  if (!t) {
    throw new Error('SQLite snapshot path is required');
  }
  return `VACUUM INTO '${t.replace(/'/g, "''")}'`;
}

async function localSqlite3Available(): Promise<boolean> {
  try {
    await execFileAsync('sqlite3', ['-version'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/** Short, user-facing message: backup logs must never show a Node stack. */
export const BUN_RUNTIME_UNAVAILABLE_MESSAGE =
  'A consistent SQLite snapshot needs the Bun runtime (bun not found on PATH)';

export class BunRuntimeUnavailableError extends Error {
  constructor(message: string = BUN_RUNTIME_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = 'BunRuntimeUnavailableError';
  }
}

let bunBinaryPromise: Promise<string | null> | null = null;

/** Test hook: forget the cached Bun path after PATH / BUN_BINARY changes. */
export function resetBunBinaryCacheForTests(): void {
  bunBinaryPromise = null;
}

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    if (!stat.isFile()) return false;
    await fs.access(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The running Bun CLI that can execute a `bun -e` script, or null when this
 * process is Node or a compiled standalone Bun executable (`bun build
 * --compile` / `bun compile`). A standalone binary still reports
 * `process.versions.bun`, but its `process.execPath` is the app itself:
 * spawning it with `-e` would start another copy of the server instead of
 * running the script.
 */
export function runningBunCli(identity: {
  bunVersion?: string;
  standalone?: boolean;
  execPath?: string;
} = {
  bunVersion: process.versions.bun,
  standalone:
    (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun
      ?.isStandaloneExecutable === true,
  execPath: process.execPath,
}): string | null {
  if (!identity.bunVersion || identity.standalone) {
    return null;
  }
  return identity.execPath ?? null;
}

/**
 * Absolute path to a Bun binary that can run a `bun -e` script.
 *
 * Development and the Docker image run this app under Bun, but `next start`
 * runs on Node, where `process.execPath` is `node`, and a standalone Bun
 * executable is not the Bun CLI either. Fall back to an explicit override,
 * then `bun` on PATH, then the default install location. Resolved once per
 * process: the binary does not change while the server runs.
 */
export async function resolveBunBinary(): Promise<string | null> {
  const running = runningBunCli();
  if (running) {
    return running;
  }
  bunBinaryPromise ??= (async () => {
    const override = process.env.BUN_BINARY?.trim();
    if (override && (await isExecutableFile(override))) {
      return override;
    }
    const exe = process.platform === 'win32' ? 'bun.exe' : 'bun';
    // No shell: a PATH entry must not be able to expand into a command line.
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, exe);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
    // os.homedir() is cached at startup under Bun; read HOME first so tests
    // (and containers that export HOME at runtime) resolve the same place.
    const home = process.env.HOME?.trim() || os.homedir();
    const installed = path.join(home, '.bun', 'bin', exe);
    if (await isExecutableFile(installed)) {
      return installed;
    }
    return null;
  })();
  return bunBinaryPromise;
}

/** First line of tool output that names a failure, never a stack frame. */
function commandFailureMessage(stdout: string, stderr: string, code: number): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Bun prints a source frame before the actual error line.
  const line =
    lines.find((candidate) => /^[A-Za-z_]*Error\b|^error:/i.test(candidate)) ?? lines[0];
  const reason = line || `exit ${code}`;
  return reason.length > 200 ? `${reason.slice(0, 199)}…` : reason;
}

/**
 * Write a transactionally consistent copy of a live SQLite database using
 * Bun's bundled SQLite in a short-lived `bun -e` process (`VACUUM INTO`).
 * Copying the main file alone while WAL mode is active misses recent commits.
 */
export async function snapshotSqliteLocal(
  dbPath: string,
  snapshotPath: string
): Promise<{ stdout: string; stderr: string; code: number }> {
  assertValidSqlitePath(dbPath);
  const bun = await resolveBunBinary();
  if (!bun) {
    throw new BunRuntimeUnavailableError();
  }
  const source = dbPath.trim();
  const script = `
import { Database } from 'bun:sqlite';
const db = new Database(process.env.LAZYBACKUP_SQLITE_SOURCE, { readonly: true });
try {
  db.run('PRAGMA busy_timeout = 5000');
  db.run(process.env.LAZYBACKUP_SQLITE_VACUUM_SQL);
} finally {
  db.close();
}
`;
  const result = await runArgv([bun, '-e', script], {
    ...process.env,
    LAZYBACKUP_SQLITE_SOURCE: source,
    LAZYBACKUP_SQLITE_VACUUM_SQL: buildSqliteVacuumIntoStatement(snapshotPath),
  });
  if (result.code !== 0) {
    throw new Error(commandFailureMessage(result.stdout, result.stderr, result.code));
  }
  return result;
}

/**
 * Consistent local SQLite snapshot without the sqlite3 CLI, used when the
 * Docker image/dev host has no sqlite3 binary. Snapshots with
 * {@link snapshotSqliteLocal} and gzips the result, so a live database is
 * never copied mid-write.
 */
export async function packSqliteSnapshotLocal(
  dbPath: string,
  archiveFilePath: string,
  options?: { archiveName?: string }
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  inspection: ArtifactInspection;
}> {
  assertValidSqlitePath(dbPath);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-sqlite-'));
  const snapshotPath = path.join(tmpDir, 'snapshot.db');
  try {
    const result = await snapshotSqliteLocal(dbPath, snapshotPath);
    const inspector = createArtifactInspector(options?.archiveName ?? '');
    await pipeline(
      createReadStream(snapshotPath),
      createGzip(),
      inspector,
      createWriteStream(archiveFilePath, { mode: 0o600 })
    );
    const inspection = await inspector.result();
    await fs.chmod(archiveFilePath, 0o600).catch(() => undefined);
    return { ...result, stderr: result.stderr, inspection };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * SQLite restore script. `source` is the quoted archive path, or empty to read
 * the gzip stream from stdin (remote restore: the artifact is never copied).
 * The decompressed database still needs a temp file next to the target for the
 * atomic rename, so the target host needs free space equal to the database.
 */
function buildRestoreSqliteScript(
  dbPath: string,
  source: string,
  expectedRawBytes?: number | null
): string {
  assertValidSqlitePath(dbPath);
  if (
    expectedRawBytes != null &&
    (!Number.isSafeInteger(expectedRawBytes) || expectedRawBytes < 0)
  ) {
    throw new Error(`Invalid expected SQLite restore size: ${expectedRawBytes}`);
  }
  const target = dbPath.trim();
  const quotedDb = shellSingleQuote(target);
  const sourceArg = source ? ` ${source}` : '';
  const tempTemplate = shellSingleQuote(`${target}.restore-XXXXXX`);
  // A replaced database must not inherit rollback/WAL sidecars from the old
  // file: SQLite would replay frames that belong to the previous database into
  // the restored one.
  const staleSidecars = ['-wal', '-shm', '-journal']
    .map((suffix) => shellSingleQuote(`${target}${suffix}`))
    .join(' ');
  // Decompress next to the target and rename only on success. Writing the
  // archive straight over the live file truncates it even when gzip fails
  // halfway, destroying the database the restore was supposed to fix.
  // A single-pass stream restore also requires the decompressed size to match
  // the manifest's raw size before the rename: the deduplicated stream holds
  // its last chunk back until every check passed, so a failed stream that
  // closed stdin at a gzip member boundary can never look complete.
  const sizeGate =
    expectedRawBytes != null
      ? ` && { sz=$(wc -c < "$tmp" | tr -d ' \t'); [ "$sz" = "${expectedRawBytes}" ] || { echo "lazybackup: restored SQLite stream is incomplete ($sz of ${expectedRawBytes} bytes)" >&2; false; }; }`
      : '';
  return [
    `${REMOTE_STANDARD_PATH} mkdir -p "$(dirname -- ${quotedDb})"`,
    // A killed restore (cancel) must not leave the database-sized temp file
    // next to the target.
    `&& tmp= && trap '[ -z "$tmp" ] || rm -f "$tmp"; exit 143' HUP INT TERM`,
    `&& tmp=$(mktemp ${tempTemplate})`,
    `&& { gzip -dc${sourceArg} > "$tmp"${sizeGate} && mv -f "$tmp" ${quotedDb} && rm -f ${staleSidecars}; ec=$?`,
    `; [ "$ec" -eq 0 ] || rm -f "$tmp"; exit "$ec"; }`,
  ].join(' ');
}

export function buildRestoreSqliteCommand(dbPath: string, archiveFilePath: string): string {
  return buildRestoreSqliteScript(dbPath, shellSingleQuote(archiveFilePath));
}

/**
 * Restore SQLite from a gzip stream on stdin (temp snapshot next to target).
 * `expectedRawBytes` (decompressed size) gates the rename when known.
 */
export function buildRestoreSqliteStreamCommand(
  dbPath: string,
  options?: { expectedRawBytes?: number | null }
): string {
  return buildRestoreSqliteScript(dbPath, '', options?.expectedRawBytes);
}

export function buildSqliteTestCommand(dbPath: string): string {
  assertValidSqlitePath(dbPath);
  const quotedDb = shellSingleQuote(dbPath.trim());
  return [
    REMOTE_STANDARD_PATH,
    `test -r ${quotedDb}`,
    `&& if command -v sqlite3 >/dev/null 2>&1; then sqlite3 ${quotedDb} 'SELECT 1'; fi`,
  ].join(' ');
}

export function connectionFromConfig(config: {
  dbEngine?: string | null;
  dbClient?: string | null;
  dbContainer?: string | null;
  dbHost?: string | null;
  dbPort?: number | null;
  dbUser?: string | null;
  dbPassword?: string | null;
  sourcePath: string;
}): DatabaseConnection {
  if (!config.dbEngine || !config.dbClient) {
    throw new Error('Database backup is missing engine or client');
  }
  if (config.dbEngine === 'sqlite') {
    assertValidSqlitePath(config.sourcePath);
    if (config.dbClient === 'docker') {
      throw new Error('SQLite dumps are native-only (no docker client)');
    }
    return {
      engine: 'sqlite',
      client: 'native',
      container: null,
      host: null,
      port: null,
      user: config.dbUser?.trim() || 'sqlite',
      password: null,
      database: config.sourcePath.trim(),
    };
  }
  if (!config.dbUser) {
    throw new Error('Database backup is missing engine, client, or user');
  }
  return {
    engine: config.dbEngine as DbEngine,
    client: config.dbClient as DbClient,
    container: config.dbContainer,
    host: config.dbHost,
    port: config.dbPort,
    user: config.dbUser,
    password: config.dbPassword,
    database: config.sourcePath,
  };
}

function isFailedExit(result: {
  code?: number | null;
  signal?: string | null;
}): boolean {
  // A control channel reports code=null when the remote command is killed; a signal
  // means the command did not finish, so the operation must not be called a
  // success (a SIGKILLed psql leaves a partially restored database).
  if (result.signal) return true;
  const code = result.code;
  return code !== 0 && code !== null && code !== undefined;
}

export type PackDatabaseResult = {
  archivePath: string;
  /** Temp directory created for the archive (`null` when the caller supplied `outputPath`). */
  tmpDir: string | null;
  stdout: string;
  stderr: string;
  /** Hash + self-test computed on the produced archive (single pass when streamed). */
  inspection: ArtifactInspection;
};

function collectStd(child: ChildProcess): {
  stdout: string;
  stderr: string;
} {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  return {
    get stdout() {
      return Buffer.concat(out).toString('utf8');
    },
    get stderr() {
      return Buffer.concat(err).toString('utf8');
    },
  };
}

/** Stderr only: for a child whose stdout IS the backup data, never buffer or log it. */
function collectStderr(child: ChildProcess): () => string {
  const err: Buffer[] = [];
  child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
  return () => Buffer.concat(err).toString('utf8');
}

function waitChild(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

function localPasswordEnv(conn: DatabaseConnection): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const password = conn.password ?? '';
  if (password) {
    assertSafeSecret(password);
    env[passwordEnvName(conn.engine)] = password;
  }
  return env;
}

async function pipeDumpToGzip(
  argv: string[],
  archivePath: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  archiveName?: string
): Promise<{
  stdout: string;
  stderr: string;
  code: number;
  inspection?: ArtifactInspection;
}> {
  const [bin, ...args] = argv;
  const spawnOptions = signal ? { env, signal } : { env };
  const dump = spawn(bin, args, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] });
  const gzip = spawn('gzip', ['-c'], {
    ...(signal ? { signal } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = createWriteStream(archivePath, { mode: 0o600 });
  const inspector = createArtifactInspector(archiveName ?? '');
  dump.stdout.pipe(gzip.stdin);
  gzip.stdout.pipe(inspector).pipe(out);
  // Observe the write stream before waiting on the children: `pipe` ends it as
  // soon as gzip closes stdout, so a 'finish' listener attached afterwards can
  // miss the event and hang the run forever (seen with a fast-failing pg_dump).
  const outDone = finished(out).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
  );
  const dumpStderr = collectStderr(dump);
  const gzipStderr = collectStderr(gzip);
  const [dumpCode, gzipCode] = await Promise.all([waitChild(dump), waitChild(gzip)]);
  const writeError = await outDone;
  const stderr = `${dumpStderr()}${gzipStderr()}${
    writeError ? `\nFailed to write ${archivePath}: ${writeError.message}` : ''
  }`;
  const stdout = '';
  const code = dumpCode !== 0 ? dumpCode : gzipCode !== 0 ? gzipCode : writeError ? 1 : 0;
  // Producer command errors win over a self-test complaint about partial bytes.
  if (code !== 0 || writeError) return { stdout, stderr, code };
  const inspection = await inspector.result();
  return { stdout, stderr, code, inspection };
}

async function withLocalPasswordFile<T>(
  conn: DatabaseConnection,
  fn: (passwordFile: string) => Promise<T>
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dbpw-'));
  const file = path.join(dir, 'pw');
  await fs.writeFile(file, passwordFileContents(conn), { mode: 0o600 });
  await fs.chmod(file, 0o600);
  try {
    return await fn(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function withRemotePasswordFile<T>(
  ssh: SshSession,
  conn: DatabaseConnection,
  fn: (passwordFile: string) => Promise<T>
): Promise<T> {
  return withLocalPasswordFile(conn, async (localFile) => {
    // mktemp gives a 0700 dir, so the SFTP-created file is not world-readable
    // even before the chmod below lands.
    const made = await ssh.execCommand(
      `${REMOTE_STANDARD_PATH} mktemp -d /tmp/lazybackup-dbpw-XXXXXX`
    );
    const remoteDir = made.stdout.trim();
    if (isFailedExit(made) || !remoteDir) {
      throw new Error(
        `Failed to create remote password file: ${made.stderr || made.stdout}`
      );
    }
    const remote = `${remoteDir}/pw`;
    try {
      await ssh.putFile(localFile, remote);
      await ssh.execCommand(
        `chmod 700 ${shellSingleQuote(remoteDir)} && chmod 600 ${shellSingleQuote(remote)}`
      );
      return await fn(remote);
    } finally {
      await ssh
        .execCommand(`rm -rf ${shellSingleQuote(remoteDir)}`)
        .catch(() => {});
    }
  });
}

function testClientArgv(conn: DatabaseConnection): string[] {
  assertValidDatabaseName(conn.database);
  const host = effectiveHost(conn);
  const port = resolveDbPort(conn);
  if (conn.engine === 'postgres') {
    return [
      clientBinary(conn.engine),
      '-h',
      host,
      '-p',
      String(port),
      '-U',
      conn.user,
      '-d',
      conn.database,
      '-tAc',
      'SELECT 1',
    ];
  }
  return [
    clientBinary(conn.engine),
    '-h',
    host,
    '-P',
    String(port),
    '-u',
    conn.user,
    '-N',
    '-e',
    'SELECT 1',
    conn.database,
  ];
}

async function runArgv(
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdin?: NodeJS.ReadableStream,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string; code: number }> {
  const [bin, ...args] = argv;
  signal?.throwIfAborted();
  const child = spawn(bin, args, {
    env,
    ...(signal ? { signal } : {}),
    stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (stdin && child.stdin) {
    stdin.pipe(child.stdin);
  }
  const std = collectStd(child);
  const code = await waitChild(child);
  return { stdout: std.stdout, stderr: std.stderr, code };
}

/**
 * One short line naming why a snapshot failed, for the backup log. Error
 * messages from spawned tools can carry a whole Node/Bun stack; a warning
 * embedded in the log must not.
 */
function compactErrorReason(error: unknown, max = 200): string {
  if (!(error instanceof Error)) return 'snapshot failed';
  const code = (error as NodeJS.ErrnoException).code;
  const firstLine = error.message.split(/\r?\n/, 1)[0]?.trim();
  const reason = firstLine || code || 'snapshot failed';
  return reason.length > max ? `${reason.slice(0, max - 1)}…` : reason;
}

/**
 * One-line warning prepended to a SQLite dump when the consistent snapshot is
 * unavailable. The spawned runtime can print a multi-line stack; only the
 * reason (first line / code) belongs in a user-visible backup log.
 */
export function formatSqliteFallbackWarning(error: unknown): string {
  return `SQLite consistent snapshot unavailable (${compactErrorReason(error)}); using cp fallback`;
}

/**
 * Dump database to a temp .sql.gz on the local host. Caller must clean up
 * `tmpDir`. With `outputPath` the dump is written straight to that path (a
 * local backup destination) and `tmpDir` is `null`.
 */
export async function packDatabaseDumpLocal(
  conn: DatabaseConnection,
  options?: {
    outputPath?: string;
    signal?: AbortSignal;
    archiveName?: string;
    includeEvents?: boolean;
  }
): Promise<PackDatabaseResult> {
  const tmpDir = options?.outputPath
    ? null
    : await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-db-'));
  const archiveName = archiveFileNameForDatabase(conn.database, conn.engine);
  const archivePath = options?.outputPath ?? path.join(tmpDir!, archiveName);
  try {
    options?.signal?.throwIfAborted();
    let result: { stdout: string; stderr: string; code: number; inspection?: ArtifactInspection };
    if (conn.engine === 'sqlite') {
      if (await localSqlite3Available()) {
        const cmd = buildPackDatabaseCommand(conn, archivePath);
        result = await runArgv(['/bin/sh', '-c', cmd], { ...process.env }, undefined, options?.signal);
      } else {
        try {
          result = await packSqliteSnapshotLocal(conn.database, archivePath, {
            archiveName: options?.archiveName,
          });
        } catch (snapshotError) {
          if (snapshotError instanceof ArchiveSelfTestError) throw snapshotError;
          // Non-Bun runtime (or an SQLite too old for VACUUM INTO): the shell
          // command warns and copies the live file. Keep that warning in the
          // dump stderr so it reaches the backup log, and say why.
          const fallback = await runArgv(
            ['/bin/sh', '-c', buildPackDatabaseCommand(conn, archivePath)],
            { ...process.env },
            undefined,
            options?.signal
          );
          result = {
            ...fallback,
            stderr: `${formatSqliteFallbackWarning(snapshotError)}\n${fallback.stderr}`,
          };
        }
      }
    } else if (conn.client === 'docker') {
      result = await withLocalPasswordFile(conn, async (passwordFile) => {
        const cmd = buildPackDatabaseCommand(conn, archivePath, {
          passwordFile,
          includeEvents: options?.includeEvents,
        });
        return runArgv(
          ['/bin/sh', '-c', cmd],
          { ...process.env },
          undefined,
          options?.signal
        );
      });
    } else {
      result = await pipeDumpToGzip(
        buildDumpArgv(conn, { includeEvents: options?.includeEvents }),
        archivePath,
        localPasswordEnv(conn),
        options?.signal,
        options?.archiveName
      );
    }
    if (result.code !== 0) {
      throw new Error((result.stderr || result.stdout).trim() || `exit ${result.code}`);
    }
    const inspection =
      result.inspection ??
      (await inspectArtifactFile(archivePath, options?.archiveName ?? ''));
    // Shell redirects (docker/sqlite paths) create with the process umask; the
    // archive holds full DB contents, so always restrict it to the owner.
    await fs.chmod(archivePath, 0o600).catch(() => undefined);
    return {
      archivePath,
      tmpDir,
      stdout: result.stdout,
      stderr: result.stderr,
      inspection,
    };
  } catch (error) {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    } else {
      await fs.rm(archivePath, { force: true }).catch(() => {});
    }
    if (error instanceof ArchiveSelfTestError) throw error;
    throw new Error(
      `Failed to dump database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

export type StreamedDatabaseArchive = {
  /** Archive written on the LazyBackup host (caller picks the temp path). */
  archivePath: string;
  bytes: number;
  stderr: string;
  /** Hash + self-test computed on the streamed bytes (single pass). */
  inspection: ArtifactInspection;
};

/**
 * Dump a database on a remote host and stream its gzip output straight into a
 * local file over SSH.
 *
 * Nothing is written to the source's `/tmp` except the one-byte pipeline status
 * file (Postgres/MySQL/MariaDB) or the temporary SQLite snapshot that
 * `.backup`/`VACUUM INTO` requires (removed on every exit path). The source's
 * exit status reflects the dump stage, not just gzip.
 */
export async function packDatabaseDumpRemote(options: {
  ssh: SshSession;
  conn: DatabaseConnection;
  outputPath: string;
  target: SshCommandTarget;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  /** Cap the receive rate in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /** Archive name used by the single-pass self-test (omitted = hash only). */
  archiveName?: string;
  /** MySQL/MariaDB: add --events after a successful SHOW EVENTS probe. */
  includeEvents?: boolean;
}): Promise<StreamedDatabaseArchive> {
  const { ssh, conn, outputPath, target } = options;
  try {
    const inspector = createArtifactInspector(options.archiveName ?? '');
    const streamed =
      conn.engine === 'sqlite'
        ? await streamRemoteCommandToFile({
            ...target,
            remoteCommand: buildPackDatabaseStreamCommand(conn),
            outputPath,
            signal: options.signal,
            spawnImpl: options.spawnImpl,
            bandwidthLimitKbps: options.bandwidthLimitKbps,
            outputTransform: inspector,
          })
        : await withRemotePasswordFile(ssh, conn, async (passwordFile) => {
            const remoteCommand = buildPackDatabaseStreamCommand(conn, {
              passwordFile,
              includeEvents: options.includeEvents,
            });
            return streamRemoteCommandToFile({
              ...target,
              remoteCommand,
              outputPath,
              signal: options.signal,
              spawnImpl: options.spawnImpl,
              bandwidthLimitKbps: options.bandwidthLimitKbps,
              outputTransform: inspector,
            });
          });
    const inspection = await inspector.result();
    // The stream is created with the process umask; the archive holds full DB
    // contents, so always restrict it to the owner.
    await fs.chmod(outputPath, 0o600).catch(() => undefined);
    return {
      archivePath: outputPath,
      bytes: streamed.bytes,
      stderr: streamed.stderr,
      inspection,
    };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) {
      await fs.rm(outputPath, { force: true }).catch(() => undefined);
      throw error;
    }
    throw new Error(
      `Failed to dump database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

export type StreamedDatabaseDump = {
  /** gzip bytes written into the sink. */
  bytes: number;
  stdout: string;
  stderr: string;
  /** Hash + self-test computed on the streamed bytes (single pass). */
  inspection: ArtifactInspection;
};

/** gzip/write failure after the SQLite snapshot (no cp fallback: bytes already left). */
class SqliteStreamWriteError extends Error {}

function countingTransform(onBytes: (count: number) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      onBytes(chunk.length);
      callback(null, chunk);
    },
  });
}

/**
 * Like {@link packDatabaseDumpLocal}, but writes the gzip stream into `sink`
 * instead of a file (deduplicated landing without a temporary archive). The
 * promise resolves only after the dump command exited 0 (its pipeline status
 * covers the dump stage, not just gzip) and the archive self-test passed;
 * any failure rejects. `sink` is written to but its completion is owned by
 * the caller (see `lib/backup/dedup-archive-stream.ts`).
 */
export async function streamDatabaseDumpLocal(
  conn: DatabaseConnection,
  options: {
    sink: Writable;
    signal?: AbortSignal;
    archiveName?: string;
    /** Test seam for the dump command (shell pipelines). */
    spawnImpl?: StreamSpawn;
    /** Test seam: whether the `sqlite3` CLI is available on this host. */
    sqlite3Available?: () => Promise<boolean>;
    /** MySQL/MariaDB: add --events after a successful SHOW EVENTS probe. */
    includeEvents?: boolean;
  }
): Promise<StreamedDatabaseDump> {
  const archiveName = options.archiveName ?? archiveFileNameForDatabase(conn.database, conn.engine);
  const inspector = createArtifactInspector(archiveName);
  const runShell = (command: string) =>
    streamCommandOutputToStream({
      argv: ['/bin/sh', '-c', command],
      outputStream: options.sink,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
      label: 'Database dump',
      outputTransform: inspector,
    });
  try {
    options.signal?.throwIfAborted();
    let streamed: { bytes: number; stderr: string };
    if (conn.engine === 'sqlite') {
      const hasCli = await (options.sqlite3Available ?? localSqlite3Available)();
      if (hasCli) {
        streamed = await runShell(buildLocalPackDatabaseStreamCommand(conn));
      } else {
        try {
          streamed = await streamSqliteSnapshotLocal(conn.database, {
            sink: options.sink,
            inspector,
            signal: options.signal,
          });
        } catch (snapshotError) {
          if (
            snapshotError instanceof ArchiveSelfTestError ||
            snapshotError instanceof SqliteStreamWriteError ||
            options.signal?.aborted
          ) {
            throw snapshotError;
          }
          // The snapshot itself failed before any byte was written: same cp
          // fallback (and warning) as the file variant.
          const fallback = await runShell(buildLocalPackDatabaseStreamCommand(conn));
          streamed = {
            ...fallback,
            stderr: `${formatSqliteFallbackWarning(snapshotError)}\n${fallback.stderr}`,
          };
        }
      }
    } else {
      streamed = await withLocalPasswordFile(conn, (passwordFile) =>
        runShell(
          buildLocalPackDatabaseStreamCommand(conn, {
            passwordFile,
            includeEvents: options.includeEvents,
          })
        )
      );
    }
    const inspection = await inspector.result();
    return { bytes: streamed.bytes, stdout: '', stderr: streamed.stderr, inspection };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) throw error;
    throw new Error(
      `Failed to dump database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

/**
 * Bun `VACUUM INTO` snapshot (kept in a temp dir: SQLite can only snapshot to
 * a file) gzipped into `sink`; the compressed archive is never staged.
 */
async function streamSqliteSnapshotLocal(
  dbPath: string,
  options: { sink: Writable; inspector: Transform; signal?: AbortSignal }
): Promise<{ bytes: number; stderr: string }> {
  assertValidSqlitePath(dbPath);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-sqlite-'));
  const snapshotPath = path.join(tmpDir, 'snapshot.db');
  try {
    const result = await snapshotSqliteLocal(dbPath, snapshotPath);
    let bytes = 0;
    try {
      await pipeline(
        createReadStream(snapshotPath),
        createGzip(),
        options.inspector,
        countingTransform((count) => {
          bytes += count;
        }),
        options.sink,
        ...(options.signal ? [{ signal: options.signal }] : [])
      );
    } catch (error) {
      if (error instanceof ArchiveSelfTestError) throw error;
      throw new SqliteStreamWriteError(
        error instanceof Error ? error.message : String(error)
      );
    }
    return { bytes, stderr: result.stderr };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Like {@link packDatabaseDumpRemote}, but pipes the SSH stdout into `sink`
 * (no file on this host). Resolves only when the remote command exited 0 —
 * its pipeline status file makes a failed pg_dump/mysqldump exit non-zero
 * even though gzip closed its stream cleanly — and the self-test passed.
 */
export async function streamDatabaseDumpRemote(options: {
  ssh: SshSession;
  conn: DatabaseConnection;
  sink: Writable;
  target: SshCommandTarget;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
  bandwidthLimitKbps?: number | null;
  archiveName?: string;
  /** MySQL/MariaDB: add --events after a successful SHOW EVENTS probe. */
  includeEvents?: boolean;
  /** Test seam: wraps the remote password file handling. */
  withPasswordFile?: <T>(fn: (passwordFile: string) => Promise<T>) => Promise<T>;
}): Promise<StreamedDatabaseDump> {
  const { ssh, conn, target } = options;
  try {
    const inspector = createArtifactInspector(options.archiveName ?? '');
    const run = (remoteCommand: string) =>
      streamRemoteCommandToStream({
        ...target,
        remoteCommand,
        outputStream: options.sink,
        signal: options.signal,
        spawnImpl: options.spawnImpl,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        outputTransform: inspector,
      });
    const withPasswordFile =
      options.withPasswordFile ??
      (<T>(fn: (passwordFile: string) => Promise<T>) => withRemotePasswordFile(ssh, conn, fn));
    const streamed =
      conn.engine === 'sqlite'
        ? await run(buildPackDatabaseStreamCommand(conn))
        : await withPasswordFile((passwordFile) =>
            run(
              buildPackDatabaseStreamCommand(conn, {
                passwordFile,
                includeEvents: options.includeEvents,
              })
            )
          );
    const inspection = await inspector.result();
    return { bytes: streamed.bytes, stdout: '', stderr: streamed.stderr, inspection };
  } catch (error) {
    if (error instanceof ArchiveSelfTestError) throw error;
    throw new Error(
      `Failed to dump database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

export async function restoreDatabaseLocal(
  conn: DatabaseConnection,
  input: RestoreArtifactInput,
  options?: { signal?: AbortSignal; spawnImpl?: StreamSpawn }
): Promise<{ stdout: string; stderr: string }> {
  options?.signal?.throwIfAborted();
  if (input.kind === 'stream') {
    return restoreDatabaseLocalFromStream(conn, input, options);
  }
  const archiveFilePath = input.path;
  if (conn.engine === 'sqlite') {
    const cmd = buildRestoreDatabaseCommand(conn, archiveFilePath);
    const result = await runArgv(
      ['/bin/sh', '-c', cmd],
      { ...process.env },
      undefined,
      options?.signal
    );
    if (result.code !== 0) {
      throw new Error(
        `Failed to restore database ${conn.database}: ${(result.stderr || result.stdout).trim()}`
      );
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }
  if (conn.client === 'docker') {
    const result = await withLocalPasswordFile(conn, async (passwordFile) => {
      const cmd = buildRestoreDatabaseCommand(conn, archiveFilePath, { passwordFile });
      return runArgv(['/bin/sh', '-c', cmd], { ...process.env }, undefined, options?.signal);
    });
    if (result.code !== 0) {
      throw new Error(
        `Failed to restore database ${conn.database}: ${(result.stderr || result.stdout).trim()}`
      );
    }
    return { stdout: result.stdout, stderr: result.stderr };
  }

  // Native restore runs the same verified pipeline as remote/docker restores:
  // gzip integrity check, MySQL/MariaDB DEFINER stripping, and
  // ON_ERROR_STOP + --single-transaction for PostgreSQL. Passwords still come
  // from the environment (PGPASSWORD / MYSQL_PWD), never argv.
  const result = await runArgv(
    ['/bin/sh', '-c', buildRestoreDatabaseCommand(conn, archiveFilePath)],
    localPasswordEnv(conn),
    undefined,
    options?.signal
  );
  if (result.code !== 0) {
    throw new Error(
      `Failed to restore database ${conn.database}: ${(result.stderr || result.stdout).trim()}`
    );
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Local restore from a reopenable stream (deduplicated artifact, no staged
 * archive). Non-SQLite: one full gunzip verification pass, then the load pass
 * through the same status-checked pipeline as remote restores (password via a
 * 0600 file). SQLite: one pass into the temp file next to the target, renamed
 * only when the decompressed size matches the manifest's raw size.
 */
async function restoreDatabaseLocalFromStream(
  conn: DatabaseConnection,
  input: RestoreArtifactStreamInput,
  options?: { signal?: AbortSignal; spawnImpl?: StreamSpawn }
): Promise<{ stdout: string; stderr: string }> {
  const signal = options?.signal;
  try {
    if (conn.engine === 'sqlite' && input.rawSize == null) {
      // No commit gate available: verify the whole stream first.
      await verifyGzipStreamInput(input, signal);
    } else if (conn.engine !== 'sqlite') {
      await verifyGzipStreamInput(input, signal);
    }
    signal?.throwIfAborted();
    const run = (command: string) =>
      streamFileToCommandInput({
        argv: ['/bin/sh', '-c', command],
        ...restoreInputStreamOptions(input, signal),
        signal,
        spawnImpl: options?.spawnImpl,
        label: 'Database restore',
        // SQLite: closing stdin is enough (the size gate refuses the rename and
        // the script removes its temp file); killing could race the cleanup.
        keepRunningOnInputError: conn.engine === 'sqlite',
      });
    const streamed =
      conn.engine === 'sqlite'
        ? await run(
            buildRestoreDatabaseStreamCommand(conn, { expectedRawBytes: input.rawSize })
          )
        : await withLocalPasswordFile(conn, (passwordFile) =>
            run(buildRestoreDatabaseStreamCommand(conn, { passwordFile }))
          );
    return { stdout: '', stderr: streamed.stderr };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error(
      `Failed to restore database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

/**
 * Verification pass over a stream input: full streaming gunzip (concatenated
 * members accepted) read to the end, so the chunk store's final size/content
 * check also ran. Nothing has touched the target yet.
 */
async function verifyGzipStreamInput(
  input: RestoreArtifactStreamInput,
  signal?: AbortSignal
): Promise<void> {
  try {
    await verifyGzipRestoreInput(input, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(
      `archive failed the gzip integrity check: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  signal?.throwIfAborted();
}

/**
 * Fail early when a local dump is not a complete gzip. `gzip` is already a
 * dependency of local database restores; if the binary is missing, skip the
 * pre-check (the streamed remote command still propagates decompressor errors).
 */
async function assertLocalGzipArchive(
  filePath: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  try {
    await execFileAsync('gzip', ['-t', filePath], signal ? { signal } : undefined);
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('archive failed the gzip integrity check');
  }
  signal?.throwIfAborted();
}

/**
 * Restore a database on a remote host by streaming a local artifact into the
 * client's stdin over SSH. The dump is never copied to a remote temp directory;
 * the remote exit code covers both decompression and the SQL client.
 *
 * Non-SQLite dumps are verified with a local `gzip -t` first: stdin cannot be
 * rewound, and a truncated dump could otherwise be partially applied (MySQL has
 * no enclosing transaction) before the remote check reports the failure.
 * SQLite decompresses into a temp file next to the target and only renames it on
 * success, so it is atomic without the pre-check.
 */
export async function restoreDatabaseRemote(options: {
  ssh: SshSession;
  conn: DatabaseConnection;
  /** Local dump file, or a reopenable stream (verify pass, then load pass). */
  input: RestoreArtifactInput;
  target: SshCommandTarget;
  signal?: AbortSignal;
  spawnImpl?: StreamSpawn;
}): Promise<{ stderr: string }> {
  const { ssh, conn, input, target } = options;
  try {
    options.signal?.throwIfAborted();
    if (input.kind === 'file') {
      if (conn.engine !== 'sqlite') {
        await assertLocalGzipArchive(input.path, options.signal);
        options.signal?.throwIfAborted();
      }
    } else if (conn.engine !== 'sqlite' || input.rawSize == null) {
      await verifyGzipStreamInput(input, options.signal);
    }
    const expectedRawBytes = input.kind === 'stream' ? input.rawSize : null;
    const streamed =
      conn.engine === 'sqlite'
        ? await streamFileToRemoteCommand({
            ...target,
            remoteCommand: buildRestoreDatabaseStreamCommand(conn, { expectedRawBytes }),
            ...restoreInputStreamOptions(input, options.signal),
            signal: options.signal,
            spawnImpl: options.spawnImpl,
            keepRunningOnInputError: input.kind === 'stream',
          })
        : await withRemotePasswordFile(ssh, conn, async (passwordFile) => {
            const remoteCommand = buildRestoreDatabaseStreamCommand(conn, {
              passwordFile,
            });
            return streamFileToRemoteCommand({
              ...target,
              remoteCommand,
              ...restoreInputStreamOptions(input, options.signal),
              signal: options.signal,
              spawnImpl: options.spawnImpl,
            });
          });
    return { stderr: streamed.stderr };
  } catch (error) {
    throw new Error(
      `Failed to restore database ${conn.database}: ${
        error instanceof Error ? error.message : 'Command failed'
      }`
    );
  }
}

export async function testDatabaseConnectionLocal(
  conn: DatabaseConnection
): Promise<{ ok: true; stdout: string }> {
  let result: { stdout: string; stderr: string; code: number };
  if (conn.engine === 'sqlite') {
    const cmd = buildDatabaseTestCommand(conn);
    result = await runArgv(['/bin/sh', '-c', cmd], { ...process.env });
  } else if (conn.client === 'docker') {
    result = await withLocalPasswordFile(conn, async (passwordFile) => {
      const cmd = buildDatabaseTestCommand(conn, { passwordFile });
      return runArgv(['/bin/sh', '-c', cmd], { ...process.env });
    });
  } else {
    result = await runArgv(testClientArgv(conn), localPasswordEnv(conn));
  }
  if (result.code !== 0) {
    throw new Error(`Database connection failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return { ok: true, stdout: result.stdout.trim() };
}

export async function testDatabaseConnectionRemote(
  ssh: SshSession,
  conn: DatabaseConnection
): Promise<{ ok: true; stdout: string }> {
  const result =
    conn.engine === 'sqlite'
      ? await ssh.execCommand(buildDatabaseTestCommand(conn))
      : await withRemotePasswordFile(ssh, conn, async (passwordFile) => {
          const cmd = buildDatabaseTestCommand(conn, { passwordFile });
          return ssh.execCommand(cmd);
        });
  if (isFailedExit(result)) {
    throw new Error(`Database connection failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return { ok: true, stdout: (result.stdout || '').trim() };
}

export async function cleanupLocalDbTmpDir(tmpDir: string): Promise<void> {
  if (!tmpDir.includes('lazybackup-db-')) {
    throw new Error(`Refusing to delete unexpected local path: ${tmpDir}`);
  }
  await fs.rm(tmpDir, { recursive: true, force: true });
}
