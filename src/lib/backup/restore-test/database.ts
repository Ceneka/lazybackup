/**
 * PostgreSQL / MySQL / MariaDB restore test.
 *
 * Loads the dump into a disposable, network-less container created from the
 * source's own image (dbClient=docker) or the matching major-version image
 * detected from the dump header (override with `restoreTestImage`). The load
 * uses the same `restoreDatabaseLocal` / `restoreDatabaseRemote` pipeline as a
 * real restore (gzip verification, PostgreSQL transaction_timeout filter and
 * ON_ERROR_STOP, MySQL DEFINER stripping), with a random root password. The
 * container never publishes ports, has no bind mounts, and is removed with
 * `docker rm -fv` in every exit path (including cancel).
 */
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { createGunzip } from 'zlib';
import {
  DB_NAME_RE,
  restoreDatabaseLocal,
  restoreDatabaseRemote,
  type DatabaseConnection,
  type DbEngine,
} from '@/lib/database';
import { shellSingleQuote } from '@/lib/ssh/rsync';
import type { RestoreArtifactInput } from '../restore-input';
import {
  cleanupRestoreTestContainers,
  dockerCommand,
  getRestoreTestInstanceId,
  markRestoreTestContainerActive,
  restoreTestContainerName,
  unmarkRestoreTestContainerActive,
  type RestoreTestDockerHost,
} from './command';
import { detectDumpImage, isValidRestoreTestImage } from './image';
import { RestoreTestUnavailableError } from './types';
import { formatCount } from './types';

const MIB = 1024 * 1024;
const READY_TIMEOUT_MS = 180_000;
const DOCKER_QUERY_TIMEOUT_MS = 20_000;
const EXACT_COUNT_QUERY_TIMEOUT_MS = 8_000;
const EXACT_COUNT_TOTAL_BUDGET_MS = 30_000;

export type DatabaseRestoreTestResult = {
  engine: DbEngine;
  image: string;
  hostKind: 'local' | 'server';
  hostLabel: string;
  tables: number;
  rows: number;
  rowsExact: boolean;
  dumpHadTables: boolean;
  durationMs: number;
  note: string;
};

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Aborted');
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Read the first `maxBytes` of decompressed dump text (for headers/tables). */
export async function peekDumpText(
  input: RestoreArtifactInput,
  signal?: AbortSignal,
  maxBytes = 1024 * 1024
): Promise<string> {
  signal?.throwIfAborted();
  const source = input.kind === 'file' ? createReadStream(input.path) : input.open(signal);
  const gunzip = createGunzip();
  const chunks: Buffer[] = [];
  let total = 0;
  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => finish(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      const text = Buffer.concat(chunks).subarray(0, maxBytes).toString('utf8');
      try {
        gunzip.destroy();
        source.destroy?.();
      } catch {
        // ignore
      }
      if (error && total === 0) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolve(text);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    source.on('error', (error) => finish(error));
    gunzip.on('error', (error) => finish(error));
    gunzip.on('data', (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === 'string'
          ? Buffer.from(chunk)
          : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      if (total >= maxBytes) finish();
    });
    gunzip.on('end', () => finish());
    source.pipe(gunzip);
  });
}

export function dumpDeclaresTables(text: string): boolean {
  return /^\s*CREATE\s+TABLE\b/im.test(text);
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quotePgIdent(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function quoteMysqlIdent(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``;
}

function normalizeDbName(raw: string | null | undefined): string {
  const value = (raw ?? '').trim();
  return value && DB_NAME_RE.test(value) ? value : 'restoretest';
}

function inspectImageArgs(container: string): string[] {
  return ['inspect', '--format', '{{.Config.Image}}', container];
}

async function inspectContainerImage(
  host: RestoreTestDockerHost,
  container: string,
  signal: AbortSignal
): Promise<string | null> {
  const result = await host.exec(dockerCommand(inspectImageArgs(container)), {
    signal,
    timeoutMs: 15_000,
  });
  if (result.code !== 0) return null;
  const image = result.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
  return image && isValidRestoreTestImage(image) ? image : null;
}

function psqlExecCommand(options: {
  container: string;
  user: string;
  database: string;
  password: string;
  sql: string;
  flags?: string;
}): string {
  return [
    `PGPASSWORD=${shellSingleQuote(options.password)}`,
    'docker exec -e PGPASSWORD',
    shellSingleQuote(options.container),
    'psql',
    '-h 127.0.0.1',
    '-U',
    shellSingleQuote(options.user),
    '-d',
    shellSingleQuote(options.database),
    '-v ON_ERROR_STOP=1',
    options.flags ?? '-tA',
    '-c',
    shellSingleQuote(options.sql),
  ].join(' ');
}

function mysqlExecCommand(options: {
  container: string;
  user: string;
  database: string;
  password: string;
  sql: string;
  client?: 'mysql' | 'mariadb';
}): string {
  return [
    `MYSQL_PWD=${shellSingleQuote(options.password)}`,
    'docker exec -e MYSQL_PWD',
    shellSingleQuote(options.container),
    options.client === 'mariadb' ? 'mariadb' : 'mysql',
    '-h 127.0.0.1',
    '-u',
    shellSingleQuote(options.user),
    '-N -B -e',
    shellSingleQuote(options.sql),
    shellSingleQuote(options.database),
  ].join(' ');
}

async function containerLogs(host: RestoreTestDockerHost, container: string): Promise<string> {
  try {
    const logs = await host.exec(
      dockerCommand(['logs', '--tail', '40', container]),
      { timeoutMs: 15_000 }
    );
    return (logs.stdout + logs.stderr).trim();
  } catch {
    return '';
  }
}

async function containerIsRunning(
  host: RestoreTestDockerHost,
  container: string,
  signal: AbortSignal
): Promise<boolean | null> {
  const result = await host.exec(
    dockerCommand(['inspect', '--format', '{{.State.Running}}', container]),
    { signal, timeoutMs: 15_000 }
  );
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

async function waitForDatabaseReady(options: {
  host: RestoreTestDockerHost;
  container: string;
  engine: DbEngine;
  user: string;
  database: string;
  password: string;
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<void> {
  const { host, container, engine, user, database, password, signal, log } = options;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastError = '';
  let iteration = 0;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    iteration += 1;
    const running = await containerIsRunning(host, container, signal);
    if (running === false) {
      const logs = await containerLogs(host, container);
      throw new Error(
        `Restore-test container exited before accepting connections${lastError ? `: ${lastError}` : ''}${logs ? `\n${logs}` : ''}`
      );
    }
    const probe =
      engine === 'postgres'
        ? await host.exec(psqlExecCommand({ container, user, database, password, sql: 'SELECT 1' }), {
            signal,
            timeoutMs: 15_000,
          })
        : await host.exec(
            mysqlExecCommand({
              container,
              user,
              database,
              password,
              sql: 'SELECT 1',
              client: engine === 'mariadb' ? 'mariadb' : 'mysql',
            }),
            { signal, timeoutMs: 15_000 }
          );
    if (probe.code === 0) {
      log(`Temporary ${engine} container is ready.`);
      return;
    }
    lastError = (probe.stderr || probe.stdout || `exit ${probe.code}`).trim().split('\n')[0] ?? '';
    if (iteration % 10 === 0) {
      log(`Waiting for the temporary ${engine} container to accept connections…`);
    }
    await sleepAbortable(1000, signal);
  }
  const logs = await containerLogs(host, container);
  throw new Error(
    `Temporary ${engine} container was not ready after ${Math.round(READY_TIMEOUT_MS / 1000)} s${lastError ? `: ${lastError}` : ''}${logs ? `\n${logs}` : ''}`
  );
}

export type DatabaseStats = {
  tables: number;
  rows: number;
  rowsExact: boolean;
};

export async function collectPostgresStats(options: {
  query: (sql: string, timeoutMs?: number) => Promise<{ ok: true; stdout: string } | { ok: false; error: string }>;
  signal?: AbortSignal;
  exactBudgetMs?: number;
  exactTimeoutMs?: number;
}): Promise<DatabaseStats> {
  const list = await options.query(
    `SELECT table_schema || '|' || table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE' ORDER BY table_schema, table_name`
  );
  if (!list.ok) throw new Error(`Could not list tables after restore: ${list.error}`);
  const tables = list.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [schema, table] = line.split('|');
      return { schema: schema ?? '', table: table ?? '' };
    })
    .filter((entry) => entry.schema && entry.table);

  const deadline = Date.now() + (options.exactBudgetMs ?? EXACT_COUNT_TOTAL_BUDGET_MS);
  let total = 0;
  let exact = true;
  for (const entry of tables) {
    options.signal?.throwIfAborted();
    if (Date.now() > deadline) {
      exact = false;
      break;
    }
    const result = await options.query(
      `SELECT count(*) FROM ${quotePgIdent(entry.schema)}.${quotePgIdent(entry.table)}`,
      options.exactTimeoutMs ?? EXACT_COUNT_QUERY_TIMEOUT_MS
    );
    if (!result.ok) {
      exact = false;
      break;
    }
    const parsed = Number(result.stdout.trim().split(/\r?\n/).pop());
    if (!Number.isFinite(parsed)) {
      exact = false;
      break;
    }
    total += parsed;
  }
  if (!exact) {
    const approx = await options.query(
      `SELECT COALESCE(SUM(GREATEST(c.reltuples, 0)), 0)::bigint FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`
    );
    const parsed = approx.ok ? Number(approx.stdout.trim()) : NaN;
    return { tables: tables.length, rows: Number.isFinite(parsed) ? parsed : total, rowsExact: false };
  }
  return { tables: tables.length, rows: total, rowsExact: true };
}

export async function collectMysqlStats(options: {
  engine: 'mysql' | 'mariadb';
  database: string;
  query: (sql: string, timeoutMs?: number) => Promise<{ ok: true; stdout: string } | { ok: false; error: string }>;
  signal?: AbortSignal;
  exactBudgetMs?: number;
  exactTimeoutMs?: number;
}): Promise<DatabaseStats> {
  const list = await options.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = ${sqlString(options.database)} AND table_type = 'BASE TABLE' ORDER BY table_name`
  );
  if (!list.ok) throw new Error(`Could not list tables after restore: ${list.error}`);
  const tables = list.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const deadline = Date.now() + (options.exactBudgetMs ?? EXACT_COUNT_TOTAL_BUDGET_MS);
  let total = 0;
  let exact = true;
  const timeoutSql =
    options.engine === 'mariadb'
      ? 'SET SESSION max_statement_time = 5;'
      : 'SET SESSION MAX_EXECUTION_TIME = 5000;';
  for (const table of tables) {
    options.signal?.throwIfAborted();
    if (Date.now() > deadline) {
      exact = false;
      break;
    }
    const result = await options.query(
      `${timeoutSql} SELECT COUNT(*) FROM ${quoteMysqlIdent(table)}`,
      options.exactTimeoutMs ?? EXACT_COUNT_QUERY_TIMEOUT_MS
    );
    if (!result.ok) {
      exact = false;
      break;
    }
    const parsed = Number(result.stdout.trim().split(/\r?\n/).pop());
    if (!Number.isFinite(parsed)) {
      exact = false;
      break;
    }
    total += parsed;
  }
  if (!exact) {
    const approx = await options.query(
      `SELECT COALESCE(SUM(table_rows), 0) FROM information_schema.tables WHERE table_schema = ${sqlString(options.database)} AND table_type = 'BASE TABLE'`
    );
    const parsed = approx.ok ? Number(approx.stdout.trim()) : NaN;
    return { tables: tables.length, rows: Number.isFinite(parsed) ? parsed : total, rowsExact: false };
  }
  return { tables: tables.length, rows: total, rowsExact: true };
}

export async function runDatabaseRestoreTest(options: {
  input: RestoreArtifactInput;
  /** Selected Docker host (source server or local). */
  host: RestoreTestDockerHost;
  runId: string;
  sourceType: string;
  /** Snapshot/live engine from config. */
  engineHint: string | null;
  dbName: string | null;
  dbClient: string | null;
  dbContainer: string | null;
  restoreTestImage: string | null;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Test seam for unit tests (already-created fake host). */
  skipHostCleanup?: boolean;
}): Promise<DatabaseRestoreTestResult> {
  const { input, host, runId, signal, log } = options;
  const started = Date.now();
  log(`Resolving a disposable ${options.engineHint ?? 'database'} container recipe…`);
  const dumpHead = await peekDumpText(input, signal);
  const detected = detectDumpImage(dumpHead, options.engineHint);
  const dumpHadTables = dumpDeclaresTables(dumpHead);

  let image = options.restoreTestImage?.trim() || null;
  if (image && !isValidRestoreTestImage(image)) {
    throw new Error(`Invalid restore test image: ${image}`);
  }
  if (!image && options.dbClient === 'docker' && options.dbContainer?.trim()) {
    const inspected = await inspectContainerImage(host, options.dbContainer.trim(), signal);
    if (inspected) {
      image = inspected;
      log(`Using the source container image: ${image}`);
    }
  }
  if (!image) {
    if (!detected) {
      throw new Error(
        'Could not determine a database image for the restore test (no source container image and no recognizable version header in the dump). Set an explicit restore test image for this backup.'
      );
    }
    image = detected.image;
  }

  const engine = (detected?.engine ?? options.engineHint ?? 'postgres') as DbEngine;
  if (engine === 'sqlite') {
    throw new Error('SQLite restore tests use the SQLite runner, not a container');
  }

  const database = normalizeDbName(options.dbName);
  const password = randomBytes(18).toString('hex');
  const user = engine === 'postgres' ? 'postgres' : 'root';
  const containerName = restoreTestContainerName(runId);
  const instanceId = await getRestoreTestInstanceId();
  const labelRun = runId.replace(/[\r\n]/g, '').slice(0, 120);

  if (!options.skipHostCleanup) {
    await cleanupRestoreTestContainers(host, instanceId, { signal, log });
  }
  markRestoreTestContainerActive(containerName);

  const runArgs = [
    'run',
    '-d',
    '--rm',
    '--name',
    containerName,
    '--label',
    `lazybackup.restore-test=${labelRun}`,
    '--label',
    `lazybackup.restore-test-instance=${instanceId}`,
    '--network',
    'none',
    '--memory',
    '1g',
    '--cpus',
    '2',
  ];
  if (engine === 'postgres') {
    runArgs.push(
      '-e',
      `POSTGRES_PASSWORD=${password}`,
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      `POSTGRES_DB=${database}`
    );
  } else {
    runArgs.push(
      '-e',
      `MYSQL_ROOT_PASSWORD=${password}`,
      '-e',
      `MYSQL_DATABASE=${database}`,
      '-e',
      `MARIADB_ROOT_PASSWORD=${password}`,
      '-e',
      `MARIADB_DATABASE=${database}`
    );
  }
  runArgs.push(image);
  if (engine !== 'postgres') {
    // Events must not fire inside the disposable test database.
    runArgs.push('--event-scheduler=OFF');
  }

  let created = false;
  try {
    signal.throwIfAborted();
    log(
      `Starting temporary ${engine} container ${containerName} from ${image} (no network, no bind mounts)…`
    );
    const createdResult = await host.exec(dockerCommand(runArgs), {
      signal,
      timeoutMs: 10 * 60 * 1000,
    });
    if (createdResult.code !== 0) {
      throw new Error(
        `Could not start temporary ${engine} container from ${image}: ${(createdResult.stderr || createdResult.stdout || `exit ${createdResult.code}`).trim()}`
      );
    }
    created = true;

    await waitForDatabaseReady({
      host,
      container: containerName,
      engine,
      user,
      database,
      password,
      signal,
      log,
    });
    signal.throwIfAborted();

    const conn: DatabaseConnection = {
      engine,
      client: 'docker',
      container: containerName,
      host: '127.0.0.1',
      port: engine === 'postgres' ? 5432 : 3306,
      user,
      password,
      database,
    };
    log(`Loading the dump into the temporary ${engine} container…`);
    if (host.kind === 'server') {
      if (!host.ssh || !host.sshTarget) {
        throw new Error('SSH connection to the Docker host is unavailable for loading the dump');
      }
      await restoreDatabaseRemote({
        ssh: host.ssh,
        conn,
        input,
        target: host.sshTarget,
        signal,
      });
    } else {
      await restoreDatabaseLocal(conn, input, { signal });
    }
    signal.throwIfAborted();
    log('Dump loaded; checking tables and row counts…');

    const query =
      engine === 'postgres'
        ? async (sql: string, timeoutMs = DOCKER_QUERY_TIMEOUT_MS) => {
            const result = await host.exec(
              psqlExecCommand({ container: containerName, user, database, password, sql }),
              { signal, timeoutMs }
            );
            if (result.code !== 0) {
              return {
                ok: false as const,
                error: (result.stderr || result.stdout || `exit ${result.code}`).trim(),
              };
            }
            return { ok: true as const, stdout: result.stdout };
          }
        : async (sql: string, timeoutMs = DOCKER_QUERY_TIMEOUT_MS) => {
            const result = await host.exec(
              mysqlExecCommand({
                container: containerName,
                user,
                database,
                password,
                sql,
                client: engine === 'mariadb' ? 'mariadb' : 'mysql',
              }),
              { signal, timeoutMs }
            );
            if (result.code !== 0) {
              return {
                ok: false as const,
                error: (result.stderr || result.stdout || `exit ${result.code}`).trim(),
              };
            }
            return { ok: true as const, stdout: result.stdout };
          };

    const stats =
      engine === 'postgres'
        ? await collectPostgresStats({ query, signal })
        : await collectMysqlStats({
            engine: engine === 'mariadb' ? 'mariadb' : 'mysql',
            database,
            query,
            signal,
          });
    if (dumpHadTables && stats.tables === 0) {
      throw new Error(
        'The dump declared tables but none exist in the restored database'
      );
    }
    const durationMs = Date.now() - started;
    const rowsLabel = `${stats.rowsExact ? '' : '~'}${formatCount(stats.rows)}`;
    const note = `Loaded into a temporary ${image} container: ${stats.tables} table${stats.tables === 1 ? '' : 's'}, ${rowsLabel} row${stats.rows === 1 ? '' : 's'}${stats.rowsExact ? '' : ' (estimated)'}`;
    log(`${note}.`);
    return {
      engine,
      image,
      hostKind: host.kind,
      hostLabel: host.label,
      tables: stats.tables,
      rows: stats.rows,
      rowsExact: stats.rowsExact,
      dumpHadTables,
      durationMs,
      note,
    };
  } catch (error) {
    if (signal.aborted) throw abortError(signal);
    if (created) {
      const logs = await containerLogs(host, containerName);
      if (logs) log(`Temporary container logs:\n${logs}`);
    }
    throw error;
  } finally {
    if (created) {
      try {
        // Cleanup must run even after a cancel; use a fresh short timeout and
        // no aborted signal so the container is never left behind.
        const removed = await host.exec(
          dockerCommand(['rm', '-fv', containerName]),
          { timeoutMs: 30_000 }
        );
        if (removed.code === 0) {
          log(`Removed temporary container ${containerName}.`);
        } else {
          log(
            `Warning: could not remove temporary container ${containerName}: ${(removed.stderr || removed.stdout).trim()}`
          );
        }
      } catch (cleanupError) {
        log(
          `Warning: could not remove temporary container ${containerName}: ${
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
          }`
        );
      }
    } else {
      // `docker run` may have created the container before failing/cancelling.
      await host
        .exec(dockerCommand(['rm', '-fv', containerName]), { timeoutMs: 30_000 })
        .catch(() => {});
    }
    unmarkRestoreTestContainerActive(containerName);
  }
}
