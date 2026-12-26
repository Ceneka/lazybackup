/**
 * PostgreSQL / MySQL / MariaDB restore test.
 *
 * Loads the dump into a disposable, network-less container created from the
 * source's own image (dbClient=docker) or the matching major-version image
 * detected from the dump header (override with `restoreTestImage`). The load
 * uses the same `restoreDatabaseLocal` / `restoreDatabaseRemote` pipeline as a
 * real restore (verification pass, statement filter, single PostgreSQL
 * transaction), with a random root password. The restored object counts are
 * compared with the ones the run recorded. The
 * container never publishes ports, has no bind mounts, and is removed with
 * `docker rm -fv` in every exit path (including cancel).
 */
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import fs from 'fs/promises';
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
import {
  classifyRestoreTestInfrastructureError,
  isMissingExtensionMessage,
} from './errors';
import { RestoreTestUnavailableError } from './types';
import { formatCount } from './types';
import {
  objectCountsQuery,
  parseObjectCountsRow,
  type DatabaseObjectCounts,
} from '@/lib/database/object-counts';
import { assertObjectCounts } from './object-counts';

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
      throw new RestoreTestUnavailableError(
        `Restore-test container exited before accepting connections${lastError ? `: ${lastError}` : ''}${logs ? `\n${logs}` : ''}`,
        { reason: 'container-not-ready' }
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
  throw new RestoreTestUnavailableError(
    `Temporary ${engine} container was not ready after ${Math.round(READY_TIMEOUT_MS / 1000)} s${lastError ? `: ${lastError}` : ''}${logs ? `\n${logs}` : ''}`,
    { reason: 'container-not-ready' }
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

const GIB = 1024 * 1024 * 1024;
const DF_TIMEOUT_MS = 15_000;

export function databaseDataDir(engine: DbEngine): string {
  return engine === 'postgres' ? '/var/lib/postgresql/data' : '/var/lib/mysql';
}

/**
 * Prudent raw dump size for the Docker disk-space preflight: the manifest's
 * plaintext size when the artifact is a stream, else compressed bytes × 10.
 */
export async function estimateDatabaseLoadRawBytes(
  input: RestoreArtifactInput
): Promise<number | null> {
  if (input.kind === 'stream') {
    if (input.rawSize != null && input.rawSize > 0) return input.rawSize;
    if (input.size != null && input.size > 0) return input.size * 10;
    return null;
  }
  const stat = await fs.stat(input.path).catch(() => null);
  if (!stat || !stat.isFile()) return null;
  return stat.size * 10;
}

/** Disk needed to load a dump of `rawBytes`: 2.5× the dump + 1 GiB headroom. */
export function dockerLoadDiskNeedBytes(rawBytes: number): number {
  return Math.ceil(rawBytes * 2.5) + GIB;
}

/** Available bytes (column 4) from POSIX `df -Pk` output. */
export function parseDfAvailableBytes(stdout: string): number | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parts = lines[index]!.split(/\s+/);
    if (parts.length < 4) continue;
    if (/^Filesystem$/i.test(parts[0]!)) continue;
    // Standard `df -Pk`: Filesystem 1024-blocks Used Available Capacity Mounted
    const capacityIndex = parts.findIndex((part, i) => i >= 3 && /^\d+%$/.test(part));
    const availableToken =
      capacityIndex > 0 ? parts[capacityIndex - 1] : parts[3];
    const availableKb = Number(availableToken);
    if (Number.isFinite(availableKb) && availableKb >= 0) {
      return availableKb * 1024;
    }
  }
  return null;
}

async function runDf(
  host: RestoreTestDockerHost,
  container: string,
  dir: string,
  signal: AbortSignal
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    return await host.exec(dockerCommand(['exec', container, 'df', '-Pk', dir]), {
      signal,
      timeoutMs: DF_TIMEOUT_MS,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    return {
      code: 1,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Check the Docker host's free space before loading a dump into the temporary
 * container (its data root lives on the host disk, often a production disk).
 * A failed df is logged and ignored; not enough space is `unavailable`.
 */
export async function checkDockerLoadDiskSpace(options: {
  host: RestoreTestDockerHost;
  container: string;
  engine: DbEngine;
  input: RestoreArtifactInput;
  signal: AbortSignal;
  log: (line: string) => void;
}): Promise<void> {
  const { host, container, engine, input, signal, log } = options;
  const rawBytes = await estimateDatabaseLoadRawBytes(input);
  if (rawBytes == null) {
    log('Could not estimate the dump size for the Docker host disk space check; continuing.');
    return;
  }
  const neededBytes = dockerLoadDiskNeedBytes(rawBytes);
  const primaryDir = databaseDataDir(engine);
  let dir = primaryDir;
  let result = await runDf(host, container, dir, signal);
  if (result.code !== 0) {
    log(
      `Could not check free space at ${primaryDir} in the temporary container (${(
        result.stderr || result.stdout || `exit ${result.code}`
      )
        .trim()
        .split('\n')[0]}); checking / instead.`
    );
    dir = '/';
    result = await runDf(host, container, dir, signal);
  }
  if (result.code !== 0) {
    log(
      `Could not check free disk space in the temporary ${engine} container (${(
        result.stderr || result.stdout || `exit ${result.code}`
      )
        .trim()
        .split('\n')[0]}); continuing.`
    );
    return;
  }
  const freeBytes = parseDfAvailableBytes(result.stdout);
  if (freeBytes == null) {
    log(
      `Could not parse free disk space in the temporary ${engine} container (df output: ${result.stdout.trim()}); continuing.`
    );
    return;
  }
  log(
    `Docker host disk space for the temporary ${engine} database (${dir}): ${freeBytes} bytes free, need about ${neededBytes} bytes.`
  );
  if (freeBytes < neededBytes) {
    throw new RestoreTestUnavailableError(
      `Not enough free disk space on the Docker host for the restore test: ${dir} has ${freeBytes} bytes free, but loading the dump needs about ${neededBytes} bytes (2.5 × estimated raw dump ${rawBytes} bytes + 1 GiB).`,
      {
        reason: 'insufficient-docker-space',
        details: { dir, freeBytes, neededBytes, rawBytes },
      }
    );
  }
}

async function containerOomKilled(
  host: RestoreTestDockerHost,
  container: string,
  signal: AbortSignal
): Promise<boolean> {
  try {
    const result = await host.exec(
      dockerCommand(['inspect', '--format', '{{.State.OOMKilled}}', container]),
      { signal, timeoutMs: DF_TIMEOUT_MS }
    );
    return result.code === 0 && result.stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function classifyDatabaseLoadError(
  error: unknown,
  context: { image?: string | null } = {}
): RestoreTestUnavailableError | null {
  if (error instanceof RestoreTestUnavailableError) return error;
  const message = errorMessage(error);
  if (isMissingExtensionMessage(message)) {
    return classifyRestoreTestInfrastructureError(error, { image: context.image });
  }
  return classifyRestoreTestInfrastructureError(error, context);
}

export async function runDatabaseRestoreTest(options: {
  input: RestoreArtifactInput;
  /** Selected Docker host (source server or local). */
  host: RestoreTestDockerHost;
  runId: string;
  sourceType: string;
  /** Source endpoint kind and server id (whether the container lives on `host`). */
  sourceKind?: string | null;
  sourceServerId?: string | null;
  /** Snapshot/live engine from config. */
  engineHint: string | null;
  dbName: string | null;
  dbClient: string | null;
  dbContainer: string | null;
  restoreTestImage: string | null;
  /** Objects the run recorded in its log (null for older runs). */
  recordedObjects?: DatabaseObjectCounts | null;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Test seam for unit tests (already-created fake host). */
  skipHostCleanup?: boolean;
  /** Test seam: replaces the dump load step. */
  loadDump?: (options: {
    host: RestoreTestDockerHost;
    conn: DatabaseConnection;
    input: RestoreArtifactInput;
    signal: AbortSignal;
  }) => Promise<void>;
  /** Test seam: stored instance id for container labels (avoids DB access). */
  instanceId?: string;
}): Promise<DatabaseRestoreTestResult> {
  const { input, host, runId, signal, log } = options;
  const started = Date.now();
  log(`Resolving a disposable ${options.engineHint ?? 'database'} container recipe…`);
  const dumpHead = await peekDumpText(input, signal);
  const detected = detectDumpImage(dumpHead, options.engineHint);
  const dumpHadTables = dumpDeclaresTables(dumpHead);

  let image = options.restoreTestImage?.trim() || null;
  if (image && !isValidRestoreTestImage(image)) {
    throw new RestoreTestUnavailableError(`Invalid restore test image: ${image}`, {
      reason: 'invalid-image',
    });
  }
  // Inspecting the source container only makes sense on the host where it
  // actually runs: a same-named container on this host can be a different one.
  const sourceContainerOnChosenHost =
    options.sourceKind === 'local'
      ? host.kind === 'local'
      : options.sourceKind === 'server'
        ? host.kind === 'server' &&
          Boolean(options.sourceServerId) &&
          host.server?.id === options.sourceServerId
        : false;
  if (!image && options.dbClient === 'docker' && options.dbContainer?.trim()) {
    if (sourceContainerOnChosenHost) {
      const inspected = await inspectContainerImage(host, options.dbContainer.trim(), signal);
      if (inspected) {
        image = inspected;
        log(`Using the source container image: ${image}`);
      }
    } else {
      log(
        'The source database container runs on another host; choosing the restore-test image from the dump header instead.'
      );
    }
  }
  if (!image) {
    if (!detected) {
      throw new RestoreTestUnavailableError(
        'Could not determine a database image for the restore test (no source container image and no recognizable version header in the dump). Set an explicit restore test image for this backup.',
        { reason: 'image-unknown' }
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
  const instanceId = options.instanceId ?? (await getRestoreTestInstanceId());
  const labelRun = runId.replace(/[\r\n]/g, '').slice(0, 120);

  if (!options.skipHostCleanup) {
    await cleanupRestoreTestContainers(host, instanceId, { signal, log });
  }
  markRestoreTestContainerActive(containerName);

  // No `--rm`: a container killed by the OOM killer must stay inspectable
  // until we read `.State.OOMKilled`; cleanup always removes it with `rm -fv`.
  const runArgs = [
    'run',
    '-d',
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
    // The source may allow bigger rows than the image's default.
    runArgs.push('--max-allowed-packet=1073741824');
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
      throw new RestoreTestUnavailableError(
        `Could not start temporary ${engine} container from ${image}: ${(createdResult.stderr || createdResult.stdout || `exit ${createdResult.code}`).trim()}`,
        { reason: 'docker-run-failed', details: { image, engine } }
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
    await checkDockerLoadDiskSpace({
      host,
      container: containerName,
      engine,
      input,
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
    const loadDump =
      options.loadDump ??
      (async (load: {
        host: RestoreTestDockerHost;
        conn: DatabaseConnection;
        input: RestoreArtifactInput;
        signal: AbortSignal;
      }) => {
        if (load.host.kind === 'server') {
          if (!load.host.ssh || !load.host.sshTarget) {
            throw new Error('SSH connection to the Docker host is unavailable for loading the dump');
          }
          await restoreDatabaseRemote({
            ssh: load.host.ssh,
            conn: load.conn,
            input: load.input,
            target: load.host.sshTarget,
            signal: load.signal,
          });
        } else {
          await restoreDatabaseLocal(load.conn, load.input, { signal: load.signal });
        }
      });
    await loadDump({ host, conn, input, signal });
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
    const objects = await query(objectCountsQuery(engine, database));
    assertObjectCounts(
      options.recordedObjects,
      objects.ok ? parseObjectCountsRow(objects.stdout) : null,
      log
    );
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
    let finalError: unknown = error;
    if (created) {
      if (!(error instanceof RestoreTestUnavailableError)) {
        const oomKilled = await containerOomKilled(host, containerName, signal);
        if (oomKilled) {
          finalError = new RestoreTestUnavailableError(
            `Temporary ${engine} container ran out of memory (OOMKilled) while loading the dump: ${errorMessage(error)}`,
            { reason: 'oom-killed', details: { image, engine } }
          );
        } else {
          finalError =
            classifyDatabaseLoadError(error, { image }) ?? error;
        }
      }
      const logs = await containerLogs(host, containerName);
      if (logs) log(`Temporary container logs:\n${logs}`);
    }
    throw finalError;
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
