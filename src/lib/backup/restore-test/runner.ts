/**
 * Restore-test runner: pick a successful run with a live artifact, resolve it
 * exactly like a restore would, and execute the per-source-type check in a
 * disposable target. Never writes to the source, destination, database or
 * volume the backup belongs to.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { databaseArtifactEngine } from '@/lib/database';
import { parseObjectCounts } from '@/lib/database/object-counts';
import {
  assertHistoryArtifactRestorable,
  loadRestoreEndpointRows,
  looksLikePathArchiveName,
  resolveRestoreArtifactInput,
  type ResolvedRestoreArtifactInput,
} from '../index';
import { isChunkManifestArtifactPath } from '../dedup-restore';
import {
  effectiveRestoreConfig,
  parseRestoreSnapshot,
  resolveDbRestoreConnection,
} from '../restore-snapshot';
import type { RestoreArtifactInput } from '../restore-input';
import { checkRestoreArchive, checkTempSpace, estimateExtractionNeedBytes } from './archive';
import {
  getRestoreTestInstanceId,
  selectRestoreTestDockerHost,
  type RestoreTestDockerHost,
} from './command';
import { runDatabaseRestoreTest } from './database';
import { testGitRestoreArtifact } from './git';
import { testSqliteRestoreArtifact } from './sqlite';
import { testLocalPathTree, testRemotePathTree, testS3PathTree } from './tree';
import {
  formatDurationSeconds,
  RestoreTestRequestError,
  RestoreTestUnavailableError,
} from './types';

export type RestoreTestHistoryRow = typeof backupHistory.$inferSelect;

export type RestoreTestOutcome = {
  status: 'ok' | 'unavailable';
  historyId: string;
  summary: string;
  unavailableReason?: string;
  engine?: string | null;
  image?: string | null;
  host?: 'local' | 'server' | 'none' | null;
  details: Record<string, unknown>;
};

export type RestoreTestDeps = {
  /** Test seam: pre-opened Docker host selection. */
  selectDockerHost?: typeof selectRestoreTestDockerHost;
  /** Test seam: override artifact resolution. */
  resolveArtifactInput?: typeof resolveRestoreArtifactInput;
};

function normalizeServer<T extends { password?: string | null; privateKey?: string | null; sshKeyId?: string | null; systemKeyPath?: string | null }>(
  row: T
): T {
  return {
    ...row,
    password: row.password || null,
    privateKey: row.privateKey || null,
    sshKeyId: row.sshKeyId || null,
    systemKeyPath: row.systemKeyPath || null,
  };
}

async function resolveArtifact(
  deps: RestoreTestDeps,
  options: Parameters<typeof resolveRestoreArtifactInput>[0]
): Promise<ResolvedRestoreArtifactInput> {
  return (deps.resolveArtifactInput ?? resolveRestoreArtifactInput)(options);
}

async function withInput<T>(
  resolved: ResolvedRestoreArtifactInput,
  fn: (input: RestoreArtifactInput) => Promise<T>
): Promise<T> {
  try {
    return await fn(resolved.input);
  } finally {
    await resolved.dispose().catch(() => {});
  }
}

function inputCompressedBytes(input: RestoreArtifactInput): Promise<number | null> {
  if (input.kind !== 'file') return Promise.resolve(null);
  return fs
    .stat(input.path)
    .then((stat) => stat.size)
    .catch(() => null);
}

async function runArchiveCheck(options: {
  resolved: ResolvedRestoreArtifactInput;
  historyTotalSize?: number | null;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Extract even when history says huge (small tests). */
  forceSpaceCheck?: boolean;
}): Promise<{
  summary: string;
  details: Record<string, unknown>;
}> {
  const { resolved, signal, log } = options;
  const input = resolved.input;
  const compressed = await inputCompressedBytes(input);
  const rawBytes = input.kind === 'stream' ? input.rawSize ?? null : null;
  const need = estimateExtractionNeedBytes({
    rawBytes,
    compressedBytes: compressed,
    historyTotalSize: options.historyTotalSize ?? null,
  });
  const space = await checkTempSpace(need, os.tmpdir());
  const skipExtract = !space.enough;
  const result = await checkRestoreArchive({
    input,
    signal,
    log,
    skipExtract,
    skipReason: skipExtract
      ? `not enough temp space (need about ${need} bytes, ${space.path} has ${space.freeBytes ?? 'unknown'} free)`
      : null,
    tempParentDir: os.tmpdir(),
  });
  const summary = result.extracted
    ? `Extracted archive to a temporary directory: ${result.files} file${result.files === 1 ? '' : 's'}, ${result.bytes} bytes (matches the archive listing)`
    : `Checked the complete archive by reading it, not extracted (${result.note}): ${result.files} file${result.files === 1 ? '' : 's'}, ${result.bytes} bytes`;
  return {
    summary,
    details: {
      files: result.files,
      bytes: result.bytes,
      extracted: result.extracted,
      checkedByReading: !result.extracted,
      members: result.members,
      externalSymlinks: result.externalSymlinks,
      note: result.note,
    },
  };
}

export async function findRestoreTestHistory(
  configId: string,
  historyId?: string | null
): Promise<RestoreTestHistoryRow> {
  if (historyId?.trim()) {
    const row = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, historyId.trim()),
    });
    if (!row || row.configId !== configId) {
      throw new RestoreTestRequestError('Backup history entry not found for this backup', 404);
    }
    if (row.status !== 'success') {
      throw new RestoreTestRequestError('Only successful backups can be restore-tested', 400);
    }
    if (!row.artifactPath) {
      throw new RestoreTestRequestError(
        'This backup run has no stored artifact to restore-test',
        400
      );
    }
    if (row.artifactRemoved) {
      throw new RestoreTestRequestError(
        row.artifactRemovedReason?.trim()
          ? `This run's artifact was removed: ${row.artifactRemovedReason}`
          : 'This run\'s artifact was removed by retention',
        400
      );
    }
    return row;
  }
  const rows = await db.query.backupHistory.findMany({
    where: eq(backupHistory.configId, configId),
    orderBy: (table, { desc }) => [desc(table.startTime), desc(table.id)],
    limit: 50,
  });
  const latest = rows.find(
    (row) =>
      row.status === 'success' &&
      !row.artifactRemoved &&
      Boolean(row.artifactPath?.trim())
  );
  if (!latest) {
    throw new RestoreTestRequestError(
      'No successful backup with a stored artifact is available; run a backup first.',
      400
    );
  }
  return latest;
}

export async function runRestoreTest(options: {
  configId: string;
  historyId?: string | null;
  runId: string;
  signal: AbortSignal;
  log: (line: string) => void;
  phase: (phase: string) => void;
  /** Called once the run to test has been selected (job wrapper race check). */
  onHistorySelected?: (history: RestoreTestHistoryRow) => void;
  deps?: RestoreTestDeps;
}): Promise<RestoreTestOutcome> {
  const deps = options.deps ?? {};
  const { signal, log, phase } = options;
  signal.throwIfAborted();

  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, options.configId),
    with: {
      server: true,
      destinationServer: true,
      sourceS3Profile: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  });
  if (!config) {
    throw new RestoreTestRequestError('Backup configuration not found', 404);
  }
  if (config.sourceType === 'lazybackup_instance') {
    throw new RestoreTestRequestError(
      'Restore tests are not available for LazyBackup instance backups. Restore the archive manually to verify it.',
      400
    );
  }

  phase('selecting run');
  const history = await findRestoreTestHistory(config.id, options.historyId);
  options.onHistorySelected?.(history);
  const snapshot = parseRestoreSnapshot(history.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);
  const endpoints = await loadRestoreEndpointRows(
    config as unknown as Parameters<typeof loadRestoreEndpointRows>[0],
    effective
  );
  let parentConfig: {
    dbEngine: string | null;
    dbClient: string | null;
    dbContainer: string | null;
    dbHost: string | null;
    dbPort: number | null;
    dbUser: string | null;
    dbPassword: string | null;
  } | null = null;
  if (snapshot?.copyOfConfigId) {
    const parent = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, snapshot.copyOfConfigId),
      columns: {
        dbEngine: true,
        dbClient: true,
        dbContainer: true,
        dbHost: true,
        dbPort: true,
        dbUser: true,
        dbPassword: true,
      },
    });
    parentConfig = parent ?? null;
  }

  const artifactPath = history.artifactPath!;
  log(`Restore test for run ${history.id} (${effective.sourceType}) from ${artifactPath}`);
  signal.throwIfAborted();

  if (effective.destinationKind === 'peer') {
    throw new RestoreTestUnavailableError(
      'Restore tests are not supported for Bro Space peer destinations yet. Restore the run manually from History to verify it.',
      { reason: 'peer-unsupported' }
    );
  }

  const resolveOptions = {
    artifactPath,
    destinationKind: effective.destinationKind,
    destinationS3Profile: endpoints.destinationS3Profile,
    destinationPeer: endpoints.destinationPeer,
    destinationServer: endpoints.destinationServer,
    enableDedup: effective.enableDedup,
    expectedSha256: history.artifactSha256,
    historyId: history.id,
    configId: config.id,
    purpose: 'restore test',
    signal,
  } satisfies Parameters<typeof resolveRestoreArtifactInput>[0];

  const durationNote = (summary: string, started: number): string =>
    `${summary}, ${formatDurationSeconds(Date.now() - started)}`;

  // --- Database ------------------------------------------------------------
  if (effective.sourceType === 'database') {
    phase('preparing database restore test');
    const connection = resolveDbRestoreConnection({
      effective,
      config: {
        dbEngine: config.dbEngine ?? null,
        dbClient: config.dbClient ?? null,
        dbContainer: config.dbContainer ?? null,
        dbHost: config.dbHost ?? null,
        dbPort: config.dbPort ?? null,
        dbUser: config.dbUser ?? null,
        dbPassword: config.dbPassword ?? null,
      },
      parent: parentConfig,
    });
    const artifactEngine = databaseArtifactEngine(artifactPath);
    const engine = connection.dbEngine ?? config.dbEngine ?? artifactEngine;
    const started = Date.now();
    // A linked copy re-lands its parent's artifact: the parent run counted.
    const parentRun =
      snapshot?.copyOfConfigId && snapshot.parentHistoryId
        ? await db.query.backupHistory.findFirst({
            where: eq(backupHistory.id, snapshot.parentHistoryId),
            columns: { logOutput: true },
          })
        : null;
    const recorded = parseObjectCounts(history.logOutput) ?? parseObjectCounts(parentRun?.logOutput);
    if (engine === 'sqlite' || artifactEngine === 'sqlite') {
      const resolved = await resolveArtifact(deps, {
        ...resolveOptions,
        streamPasses:
          'single pass into a temporary file, renamed only after the size check',
      });
      try {
        const result = await withInput(resolved, (input) =>
          testSqliteRestoreArtifact({ input, recorded, signal, log })
        );
        return {
          status: 'ok',
          historyId: history.id,
          summary: durationNote(result.note, started),
          engine: 'sqlite',
          host: 'local',
          details: {
            engine: 'sqlite',
            integrity: result.integrity,
            tables: result.tables,
            bytes: result.bytes,
          },
        };
      } finally {
        await resolved.dispose().catch(() => {});
      }
    }

    const sourceServer =
      effective.sourceKind === 'server' && endpoints.sourceServer
        ? normalizeServer(endpoints.sourceServer)
        : null;
    const selected = await (deps.selectDockerHost ?? selectRestoreTestDockerHost)({
      sourceServer,
      signal,
      log,
    });
    if (!selected.host) {
      throw new RestoreTestUnavailableError(selected.reason ?? 'Docker is not available', {
        reason: 'docker-unavailable',
      });
    }
    const host = selected.host;
    try {
      const resolved = await resolveArtifact(deps, {
        ...resolveOptions,
        streamPasses: 'gzip verify pass, then load pass',
      });
      try {
        const result = await withInput(resolved, (input) =>
          runDatabaseRestoreTest({
            input,
            host,
            runId: options.runId,
            sourceType: effective.sourceType,
            sourceKind: effective.sourceKind,
            sourceServerId: endpoints.sourceServer?.id ?? effective.serverId ?? null,
            engineHint: engine,
            dbName: effective.dbName ?? effective.sourcePath,
            dbClient: connection.dbClient,
            dbContainer: connection.dbContainer,
            restoreTestImage: config.restoreTestImage ?? null,
            recordedObjects: recorded,
            signal,
            log,
          })
        );
        return {
          status: 'ok',
          historyId: history.id,
          summary: durationNote(result.note, started),
          engine: result.engine,
          image: result.image,
          host: result.hostKind,
          details: {
            engine: result.engine,
            image: result.image,
            hostKind: result.hostKind,
            hostLabel: result.hostLabel,
            tables: result.tables,
            rows: result.rows,
            rowsExact: result.rowsExact,
            dumpHadTables: result.dumpHadTables,
            durationMs: Date.now() - started,
          },
        };
      } finally {
        await resolved.dispose().catch(() => {});
      }
    } finally {
      await host.dispose().catch(() => {});
    }
  }

  // --- Docker volume / packed archive --------------------------------------
  if (effective.sourceType === 'docker_volume') {
    phase('checking volume archive');
    const started = Date.now();
    const resolved = await resolveArtifact(deps, {
      ...resolveOptions,
      streamPasses: 'archive check pass, then extract pass',
    });
    try {
      const check = await runArchiveCheck({
        resolved,
        historyTotalSize: history.totalSize,
        signal,
        log,
      });
      return {
        status: 'ok',
        historyId: history.id,
        summary: durationNote(check.summary, started),
        host: 'local',
        details: { kind: 'docker_volume', ...check.details },
      };
    } finally {
      await resolved.dispose().catch(() => {});
    }
  }

  // --- Git mirror ----------------------------------------------------------
  if (effective.sourceType === 'git_repo') {
    phase('checking git mirror');
    const started = Date.now();
    const resolved = await resolveArtifact(deps, {
      ...resolveOptions,
      streamPasses: 'archive check pass, then extract pass',
    });
    try {
      const result = await withInput(resolved, (input) =>
        testGitRestoreArtifact({ input, signal, log })
      );
      return {
        status: 'ok',
        historyId: history.id,
        summary: durationNote(result.note, started),
        host: 'local',
        details: {
          refs: result.refs,
          fsck: result.fsck,
          files: result.files,
          bytes: result.bytes,
        },
      };
    } finally {
      await resolved.dispose().catch(() => {});
    }
  }

  // --- Path backup: packed archive or tree ---------------------------------
  if (effective.sourceType === 'path') {
    const isDedupManifest = isChunkManifestArtifactPath(
      artifactPath,
      effective.enableDedup
    );
    let isArchive = isDedupManifest;
    if (!isArchive) {
      if (effective.destinationKind === 'local') {
        const stat = await fs.stat(artifactPath).catch(() => null);
        isArchive = Boolean(stat?.isFile() && looksLikePathArchiveName(artifactPath));
      } else {
        const base = path.posix.basename(artifactPath.replace(/\\/g, '/'));
        isArchive = looksLikePathArchiveName(base);
      }
    }

    if (isArchive) {
      phase('checking path archive');
      const started = Date.now();
      const resolved = await resolveArtifact(deps, {
        ...resolveOptions,
        streamPasses: 'archive check pass, then extract pass',
      });
      try {
        const check = await runArchiveCheck({
          resolved,
          historyTotalSize: history.totalSize,
          signal,
          log,
        });
        return {
          status: 'ok',
          historyId: history.id,
          summary: durationNote(check.summary, started),
          host: 'local',
          details: { kind: 'path_archive', ...check.details },
        };
      } finally {
        await resolved.dispose().catch(() => {});
      }
    }

    phase('checking path tree');
    const started = Date.now();
    const expectedFileCount = history.fileCount;
    const expectedTotalSize = history.totalSize;
    const treeCompareOptions = {
      expectedFileCount,
      expectedTotalSize,
      logOutput: history.logOutput,
      enableFileRetention: Boolean(config.enableFileRetention),
      destinationKind: effective.destinationKind,
    };
    let result:
      | Awaited<ReturnType<typeof testLocalPathTree>>
      | Awaited<ReturnType<typeof testRemotePathTree>>
      | Awaited<ReturnType<typeof testS3PathTree>>;
    if (effective.destinationKind === 'local') {
      result = await testLocalPathTree({
        root: artifactPath,
        ...treeCompareOptions,
        signal,
        log,
      });
    } else if (effective.destinationKind === 'server') {
      if (!endpoints.destinationServer) {
        throw new Error('Destination server is missing; cannot inspect the stored path tree');
      }
      result = await testRemotePathTree({
        server: normalizeServer(endpoints.destinationServer),
        root: artifactPath,
        ...treeCompareOptions,
        signal,
        log,
      });
    } else if (effective.destinationKind === 's3') {
      if (!endpoints.destinationS3Profile) {
        throw new Error('Destination S3 profile is missing; cannot inspect the stored path tree');
      }
      result = await testS3PathTree({
        artifactPath,
        destinationS3Profile: endpoints.destinationS3Profile,
        manifestSha256: history.artifactSha256,
        ...treeCompareOptions,
        signal,
        log,
      });
    } else {
      throw new Error(`Unsupported destination kind for a path restore test: ${effective.destinationKind}`);
    }
    return {
      status: 'ok',
      historyId: history.id,
      summary: durationNote(`Path tree check: ${result.note}`, started),
      host:
        effective.destinationKind === 'server'
          ? 'server'
          : 'local',
      details: {
        kind: 'path_tree',
        destinationKind: effective.destinationKind,
        files: result.files,
        dirs: result.dirs,
        symlinks: result.symlinks,
        entries: result.entries,
        bytes: result.bytes,
        sampleFiles: result.sampleFiles,
        sampleBytes: result.sampleBytes,
        comparedRunCounts: result.comparedRunCounts,
        expectedFiles: result.expectedFiles,
        expectedBytes: result.expectedBytes,
        note: result.note,
      },
    };
  }

  throw new RestoreTestRequestError(
    `Restore tests are not available for source type ${effective.sourceType}.`,
    400
  );
}

/** Single-flight conflict/cancellation helpers used by the job wrapper. */
export function isCancellation(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

// Re-exported for tests that need a fake host type.
export type { RestoreTestDockerHost };
