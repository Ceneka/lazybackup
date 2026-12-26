import { parseRestoreSnapshot } from '@/lib/backup/restore-snapshot';
import { sweepArchiveIndexCache } from '@/lib/backup/archive-index';
import {
  dedupCatalogConfigIdFromFileName,
  dedupCatalogRootFromEnv,
  sweepStaleDedupCatalogTemps,
} from '@/lib/dedup/catalog';
import {
  INDEX_CACHE_MARKER,
  INDEX_CACHE_MAX_IDLE_MS,
  dedupIndexCacheRootFromEnv,
  isDedupIndexCacheDisabled,
} from '@/lib/dedup/index-cache';
import type { Dirent } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import {
  auditLog,
  backupConfigs,
  backupHistory,
  restoreRuns,
  verifyRuns,
} from '@/lib/db/schema';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  AUDIT_LOG_RETENTION_DAYS,
  HISTORY_PRUNE_BATCH_SIZE,
  LOG_OUTPUT_TRIM_CHARS,
  LOG_TRIM_AFTER_DAYS,
  LOG_TRIM_MARKER_MARGIN_CHARS,
  isHistoryRowPrunable,
  shouldVacuum,
  type RetentionRow,
} from './plan';
import {
  readHistoryRetentionSettings,
  type HistoryRetentionSettings,
} from './settings';

export type MaintenanceDatabase = LibSQLDatabase<typeof schemaTypes>;

const DAY_MS = 24 * 60 * 60 * 1000;

export type MaintenancePassResult = {
  startedAt: string;
  durationMs: number;
  retentionDays: number;
  keepPerBackup: number;
  deletedHistoryRows: number;
  deletedRestoreRuns: number;
  deletedVerifyRuns: number;
  trimmedLogs: number;
  trimmedRestoreLogs: number;
  deletedAuditRows: number;
  deletedDedupCatalogs: number;
  /** Dedup index cache dirs removed (orphan configs, idle destinations, cache disabled). */
  deletedDedupIndexCaches: number;
  /** Archive file-browser indexes removed (deleted history rows, stale temps, LRU cap). */
  deletedArchiveIndexes: number;
  checkpointed: boolean;
  vacuumed: boolean;
  vacuumDurationMs: number | null;
};

export type MaintenancePassOptions = {
  /** Injected database (tests). Defaults to the app singleton, loaded lazily. */
  database?: MaintenanceDatabase;
  now?: Date;
  /** Override the stored settings (tests / explicit one-off passes). */
  retention?: Partial<HistoryRetentionSettings>;
  /** Skip VACUUM (tests that do not care about it). Defaults to true. */
  vacuum?: boolean;
  /** Override the dedup-catalog directory (tests); undefined uses the instance cache. */
  dedupCatalogDir?: string | null;
  /** Override the dedup index cache root (tests); undefined uses the env / instance cache. */
  dedupIndexCacheDir?: string | null;
  /** Override the archive-index cache root (tests); undefined uses the instance cache. */
  archiveIndexCacheDir?: string | null;
};

async function resolveDatabase(database?: MaintenanceDatabase): Promise<MaintenanceDatabase> {
  if (database) return database;
  const { db } = await import('@/lib/db');
  return db as MaintenanceDatabase;
}

/**
 * Ids protected from pruning: the parent run of every linked copy's latest run
 * (stored inside the run's `configSnapshot` JSON) plus the latest successful
 * run with a live artifact of every config. The artifact rule already covers
 * the latter, but keeping it explicit makes the safety contract auditable.
 */
async function collectProtectedIds(database: MaintenanceDatabase): Promise<string[]> {
  const protectedIds = new Set<string>();

  const copies = await database
    .select({ id: backupConfigs.id })
    .from(backupConfigs)
    .where(isNotNull(backupConfigs.copyOfConfigId));

  for (const copy of copies) {
    const latest = await database.query.backupHistory.findFirst({
      where: eq(backupHistory.configId, copy.id),
      orderBy: [desc(backupHistory.startTime)],
      columns: { configSnapshot: true },
    });
    if (!latest?.configSnapshot) continue;
    try {
      const snapshot = parseRestoreSnapshot(latest.configSnapshot);
      if (snapshot?.parentHistoryId) protectedIds.add(snapshot.parentHistoryId);
    } catch {
      // A corrupt snapshot must never block the janitor.
    }
  }

  const ranked = database.$with('maintenance_live_success').as(
    database
      .select({
        id: backupHistory.id,
        rank: sql<number>`row_number() over (
          partition by ${backupHistory.configId}
          order by ${backupHistory.startTime} desc
        )`.as('rank'),
      })
      .from(backupHistory)
      .where(
        and(
          eq(backupHistory.status, 'success'),
          eq(backupHistory.artifactRemoved, false),
          isNotNull(backupHistory.artifactPath)
        )
      )
  );
  const liveSuccesses = await database
    .with(ranked)
    .select({ id: ranked.id })
    .from(ranked)
    .where(eq(ranked.rank, 1));
  for (const row of liveSuccesses) protectedIds.add(row.id);

  return [...protectedIds];
}

/** Up to `HISTORY_PRUNE_BATCH_SIZE` ids that the rules allow deleting now. */
async function selectPrunableIds(
  database: MaintenanceDatabase,
  options: {
    retentionCutoff: Date;
    keepPerBackup: number;
    protectedIds: string[];
  }
): Promise<RetentionRow[]> {
  const ranked = database.$with('maintenance_history_rank').as(
    database
      .select({
        id: backupHistory.id,
        configId: backupHistory.configId,
        status: backupHistory.status,
        startTime: backupHistory.startTime,
        mailboxPending: backupHistory.mailboxPending,
        artifactRemoved: backupHistory.artifactRemoved,
        artifactPath: backupHistory.artifactPath,
        versionPath: backupHistory.versionPath,
        rank: sql<number>`row_number() over (
          partition by ${backupHistory.configId}
          order by ${backupHistory.startTime} desc
        )`.as('rank'),
      })
      .from(backupHistory)
  );

  return database
    .with(ranked)
    .select({
      id: ranked.id,
      configId: ranked.configId,
      status: ranked.status,
      rank: ranked.rank,
      mailboxPending: ranked.mailboxPending,
      artifactRemoved: ranked.artifactRemoved,
      artifactPath: ranked.artifactPath,
      versionPath: ranked.versionPath,
    })
    .from(ranked)
    .where(
      and(
        sql`${ranked.rank} > ${options.keepPerBackup}`,
        lt(ranked.startTime, options.retentionCutoff),
        ne(ranked.status, 'running'),
        eq(ranked.mailboxPending, false),
        or(
          eq(ranked.artifactRemoved, true),
          and(isNull(ranked.artifactPath), eq(ranked.status, 'failed'))
        ),
        or(ne(ranked.status, 'failed'), isNull(ranked.versionPath)),
        options.protectedIds.length > 0
          ? notInArray(ranked.id, options.protectedIds)
          : undefined
      )
    )
    .limit(HISTORY_PRUNE_BATCH_SIZE);
}

async function pruneHistoryRows(
  database: MaintenanceDatabase,
  options: {
    retentionCutoff: Date;
    keepPerBackup: number;
    protectedIds: string[];
  }
): Promise<number> {
  const protectedSet = new Set(options.protectedIds);
  let deleted = 0;

  for (;;) {
    const candidates = await selectPrunableIds(database, options);
    if (candidates.length === 0) break;

    // Defense in depth: the SQL applies the same filters, and the pure rule is
    // re-checked here before anything is deleted.
    const ids = candidates
      .filter((row) =>
        isHistoryRowPrunable(row, {
          keepPerBackup: options.keepPerBackup,
          protectedIds: protectedSet,
        })
      )
      .map((row) => row.id);
    if (ids.length === 0) break;

    await database.delete(backupHistory).where(inArray(backupHistory.id, ids));
    deleted += ids.length;

    // A partially-rejected batch would be returned again by the next query;
    // stop rather than loop forever.
    if (ids.length !== candidates.length) break;
  }

  return deleted;
}

/**
 * Old finished restore attempts: prune those older than retention that fall
 * beyond the newest `keepPerBackup` rows of their config, but always keep the
 * latest successful restore of every config (Status and Prometheus read it).
 */
async function pruneRestoreRuns(
  database: MaintenanceDatabase,
  options: { retentionCutoff: Date; keepPerBackup: number }
): Promise<number> {
  const latestSuccess = database.$with('maintenance_latest_restore_success').as(
    database
      .select({
        id: restoreRuns.id,
        rank: sql<number>`row_number() over (
          partition by ${restoreRuns.configId}
          order by ${restoreRuns.startTime} desc
        )`.as('rank'),
      })
      .from(restoreRuns)
      .where(eq(restoreRuns.status, 'success'))
  );
  const protectedRows = await database
    .with(latestSuccess)
    .select({ id: latestSuccess.id })
    .from(latestSuccess)
    .where(eq(latestSuccess.rank, 1));
  const protectedIds = protectedRows.map((row) => row.id);

  const ranked = database.$with('maintenance_restore_rank').as(
    database
      .select({
        id: restoreRuns.id,
        status: restoreRuns.status,
        startTime: restoreRuns.startTime,
        rank: sql<number>`row_number() over (
          partition by ${restoreRuns.configId}
          order by ${restoreRuns.startTime} desc
        )`.as('rank'),
      })
      .from(restoreRuns)
  );

  let deleted = 0;
  for (;;) {
    const candidates = await database
      .with(ranked)
      .select({ id: ranked.id })
      .from(ranked)
      .where(
        and(
          sql`${ranked.rank} > ${options.keepPerBackup}`,
          lt(ranked.startTime, options.retentionCutoff),
          ne(ranked.status, 'running'),
          protectedIds.length > 0
            ? notInArray(ranked.id, protectedIds)
            : undefined
        )
      )
      .limit(HISTORY_PRUNE_BATCH_SIZE);
    if (candidates.length === 0) break;

    const ids = candidates.map((row) => row.id);
    await database.delete(restoreRuns).where(inArray(restoreRuns.id, ids));
    deleted += ids.length;
  }

  return deleted;
}

/**
 * Keep only the last `LOG_OUTPUT_TRIM_CHARS` of logs older than
 * `LOG_TRIM_AFTER_DAYS`, with the same `…[truncated N characters]` marker the
 * write-time cap uses. Shared by backup_history and restore_runs.
 */
async function trimOldLogsInTable(
  database: MaintenanceDatabase,
  now: Date,
  table: typeof backupHistory | typeof restoreRuns
): Promise<number> {
  const cutoff = new Date(now.getTime() - LOG_TRIM_AFTER_DAYS * DAY_MS);
  const tooLong = LOG_OUTPUT_TRIM_CHARS + LOG_TRIM_MARKER_MARGIN_CHARS;
  let trimmed = 0;

  for (;;) {
    const rows = await database
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          lt(table.startTime, cutoff),
          sql`length(${table.logOutput}) > ${tooLong}`
        )
      )
      .limit(HISTORY_PRUNE_BATCH_SIZE);
    if (rows.length === 0) break;

    await database
      .update(table)
      .set({
        logOutput: sql<string>`'…[truncated ' || (length(${table.logOutput}) - ${LOG_OUTPUT_TRIM_CHARS}) || ' characters]' || char(10) || substr(${table.logOutput}, ${-LOG_OUTPUT_TRIM_CHARS})`,
      })
      .where(
        inArray(
          table.id,
          rows.map((row) => row.id)
        )
      );
    trimmed += rows.length;
  }

  return trimmed;
}

/**
 * Delete dedup catalogs whose backup config no longer exists (cascade deletes
 * from server/S3/Git/peer removal skip the explicit per-config cleanup).
 */
async function pruneOrphanDedupCatalogs(
  database: MaintenanceDatabase,
  catalogDir: string | null,
  now: Date
): Promise<number> {
  if (!catalogDir) return 0;
  let entries: Dirent[];
  try {
    entries = (await fs.readdir(catalogDir, { withFileTypes: true })) as Dirent[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const rows = await database
    .select({ id: backupConfigs.id })
    .from(backupConfigs);
  const existing = new Set(rows.map((row) => row.id));
  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // `<id>.ndjson.gz` (v3) and the v2 `<id>.json.gz` written by v0.9.1.
    const configId = dedupCatalogConfigIdFromFileName(entry.name);
    if (configId === null || existing.has(configId)) continue;
    try {
      await fs.unlink(path.join(catalogDir, entry.name));
      deleted += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`Maintenance: could not remove orphan dedup catalog ${entry.name}:`, error);
      }
    }
  }
  // Temp files of a catalog write interrupted by a crash (writes take seconds).
  try {
    deleted += await sweepStaleDedupCatalogTemps(catalogDir, now);
  } catch (error) {
    console.warn('Maintenance: could not sweep stale dedup catalog temp files:', error);
  }
  return deleted;
}

/**
 * Age out the S3/SSH dedup index cache (`<root>/<configId>/<destinationHash>/`):
 * config dirs without a config row, destination dirs whose `.last-used`
 * marker (or the dir itself) is older than 30 days, and everything when
 * `DEDUP_INDEX_CACHE=off`. Never touches the destinations themselves.
 */
async function pruneDedupIndexCache(
  database: MaintenanceDatabase,
  rootDir: string | null,
  now: Date
): Promise<number> {
  if (!rootDir) return 0;
  let configDirs: Dirent[];
  try {
    configDirs = (await fs.readdir(rootDir, { withFileTypes: true })) as Dirent[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const disabled = isDedupIndexCacheDisabled();
  const rows = await database.select({ id: backupConfigs.id }).from(backupConfigs);
  const existing = new Set(rows.map((row) => row.id));
  const cutoffMs = now.getTime() - INDEX_CACHE_MAX_IDLE_MS;
  let deleted = 0;
  const remove = async (target: string): Promise<void> => {
    try {
      await fs.rm(target, { recursive: true, force: true });
      deleted += 1;
    } catch (error) {
      console.warn(`Maintenance: could not remove dedup index cache ${target}:`, error);
    }
  };
  for (const configDir of configDirs) {
    if (!configDir.isDirectory()) continue;
    const configPath = path.join(rootDir, configDir.name);
    if (disabled || !existing.has(configDir.name)) {
      await remove(configPath);
      continue;
    }
    let destinationDirs: Dirent[];
    try {
      destinationDirs = (await fs.readdir(configPath, { withFileTypes: true })) as Dirent[];
    } catch {
      continue;
    }
    for (const destinationDir of destinationDirs) {
      if (!destinationDir.isDirectory()) continue;
      const destinationPath = path.join(configPath, destinationDir.name);
      let lastUsedMs: number | null = null;
      try {
        lastUsedMs = (await fs.stat(path.join(destinationPath, INDEX_CACHE_MARKER))).mtimeMs;
      } catch {
        try {
          lastUsedMs = (await fs.stat(destinationPath)).mtimeMs;
        } catch {
          continue;
        }
      }
      if (lastUsedMs < cutoffMs) await remove(destinationPath);
    }
  }
  return deleted;
}

/** Verify rows kept per config: the newest finished runs plus newest verify/deep. */
export const VERIFY_RUNS_KEPT_PER_CONFIG = 20;
const VERIFY_RUNS_DELETE_BATCH = 500;

/**
 * Finished verification/repair rows: keep the newest 20 per config plus the
 * latest finished verify and latest finished deep verify. Running and waiting
 * rows are never pruned. Deletes directly (no route side effects).
 */
async function pruneVerifyRuns(database: MaintenanceDatabase): Promise<number> {
  const rows = await database
    .select({
      id: verifyRuns.id,
      configId: verifyRuns.configId,
      kind: verifyRuns.kind,
      status: verifyRuns.status,
      readData: verifyRuns.readData,
      startTime: verifyRuns.startTime,
    })
    .from(verifyRuns)
    .where(inArray(verifyRuns.status, ['ok', 'problems', 'failed', 'unavailable']));

  const byConfig = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byConfig.get(row.configId) ?? [];
    list.push(row);
    byConfig.set(row.configId, list);
  }

  const protectedIds = new Set<string>();
  const toDelete: string[] = [];
  for (const list of byConfig.values()) {
    list.sort((a, b) => {
      const diff = new Date(b.startTime).getTime() - new Date(a.startTime).getTime();
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });
    list.forEach((row, index) => {
      if (index < VERIFY_RUNS_KEPT_PER_CONFIG) protectedIds.add(row.id);
    });
    const latestVerify = list.find((row) => row.kind === 'verify');
    if (latestVerify) protectedIds.add(latestVerify.id);
    const latestDeep = list.find((row) => row.kind === 'verify' && row.readData);
    if (latestDeep) protectedIds.add(latestDeep.id);
    // Keep the latest restore test and the latest successful restore test.
    const latestRestoreTest = list.find((row) => row.kind === 'restore_test');
    if (latestRestoreTest) protectedIds.add(latestRestoreTest.id);
    const latestRestoreTestOk = list.find(
      (row) => row.kind === 'restore_test' && row.status === 'ok'
    );
    if (latestRestoreTestOk) protectedIds.add(latestRestoreTestOk.id);
    for (const row of list) {
      if (!protectedIds.has(row.id)) toDelete.push(row.id);
    }
  }

  let deleted = 0;
  for (let offset = 0; offset < toDelete.length; offset += VERIFY_RUNS_DELETE_BATCH) {
    const batch = toDelete.slice(offset, offset + VERIFY_RUNS_DELETE_BATCH);
    const removed = await database
      .delete(verifyRuns)
      .where(inArray(verifyRuns.id, batch))
      .returning({ id: verifyRuns.id });
    deleted += removed.length;
  }
  return deleted;
}

async function pruneAuditLog(database: MaintenanceDatabase, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - AUDIT_LOG_RETENTION_DAYS * DAY_MS);
  const deleted = await database
    .delete(auditLog)
    .where(lt(auditLog.createdAt, cutoff))
    .returning({ id: auditLog.id });
  return deleted.length;
}

async function pragmaNumber(database: MaintenanceDatabase, pragma: string): Promise<number> {
  const result = await database.run(sql.raw(`PRAGMA ${pragma}`));
  const row = result.rows?.[0] as Record<string, unknown> | undefined;
  if (!row) return 0;
  const value = row[Object.keys(row)[0] as string];
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * One maintenance pass: prune old finished history rows (only those whose
 * artifact is gone), trim old logs, prune the audit log, then checkpoint the
 * WAL and optionally VACUUM.
 *
 * Uses direct DB deletes — never the history API — so pruning never enqueues
 * Bro Space peer deletes for artifacts that no longer exist.
 */
export async function runMaintenancePass(
  options: MaintenancePassOptions = {}
): Promise<MaintenancePassResult> {
  const startedAt = new Date();
  const now = options.now ?? startedAt;
  const database = await resolveDatabase(options.database);
  const stored = await readHistoryRetentionSettings(database);
  const retentionDays = options.retention?.retentionDays ?? stored.retentionDays;
  const keepPerBackup = options.retention?.keepPerBackup ?? stored.keepPerBackup;

  const retentionCutoff = new Date(now.getTime() - retentionDays * DAY_MS);
  let deletedHistoryRows = 0;
  let deletedRestoreRuns = 0;
  if (retentionDays > 0) {
    const protectedIds = await collectProtectedIds(database);
    deletedHistoryRows = await pruneHistoryRows(database, {
      retentionCutoff,
      keepPerBackup,
      protectedIds,
    });
    deletedRestoreRuns = await pruneRestoreRuns(database, {
      retentionCutoff,
      keepPerBackup,
    });
  }

  const trimmedLogs = await trimOldLogsInTable(database, now, backupHistory);
  const trimmedRestoreLogs = await trimOldLogsInTable(database, now, restoreRuns);
  let deletedVerifyRuns = 0;
  try {
    deletedVerifyRuns = await pruneVerifyRuns(database);
  } catch (error) {
    console.warn('Maintenance: verify run pruning failed:', error);
  }
  const deletedAuditRows = await pruneAuditLog(database, now);
  const deletedDedupCatalogs = await pruneOrphanDedupCatalogs(
    database,
    options.dedupCatalogDir === undefined
      ? dedupCatalogRootFromEnv()
      : options.dedupCatalogDir,
    now
  );
  let deletedDedupIndexCaches = 0;
  try {
    deletedDedupIndexCaches = await pruneDedupIndexCache(
      database,
      options.dedupIndexCacheDir === undefined
        ? dedupIndexCacheRootFromEnv()
        : options.dedupIndexCacheDir,
      now
    );
  } catch (error) {
    console.warn('Maintenance: dedup index cache cleanup failed:', error);
  }
  // Crash leftovers: stale lazybackup-* temp dirs and containers labeled for
  // this instance's restore tests. Both are best-effort and never fail a pass.
  // Injected test databases skip the filesystem/Docker cleanup (they need the
  // real app environment / are noise in unit tests).
  if (options.database === undefined) {
    try {
      const { cleanupLocalRestoreTestContainers } = await import(
        '@/lib/backup/restore-test/command'
      );
      const removed = await cleanupLocalRestoreTestContainers();
      if (removed > 0) {
        console.log(`Maintenance: removed ${removed} stale restore-test container(s)`);
      }
    } catch (error) {
      console.warn('Maintenance: restore-test container cleanup failed:', error);
    }
    try {
      const { processStartMs, sweepStaleAppTemps } = await import('@/lib/maintenance/temp-sweep');
      const swept = await sweepStaleAppTemps({ liveSinceMs: processStartMs() });
      if (swept.tempDirsRemoved > 0) {
        console.log(`Maintenance: removed ${swept.tempDirsRemoved} stale temp dir(s)`);
      }
    } catch (error) {
      console.warn('Maintenance: temp sweep failed:', error);
    }
  }

  let deletedArchiveIndexes = 0;
  try {
    const liveHistory = await database
      .select({ id: backupHistory.id })
      .from(backupHistory);
    deletedArchiveIndexes = await sweepArchiveIndexCache({
      liveHistoryIds: new Set(liveHistory.map((row) => row.id)),
      cacheRoot: options.archiveIndexCacheDir,
      now,
    });
  } catch (error) {
    console.warn('Maintenance: archive index cache cleanup failed:', error);
  }

  let checkpointed = false;
  let vacuumed = false;
  let vacuumDurationMs: number | null = null;

  if (
    deletedHistoryRows > 0 ||
    deletedRestoreRuns > 0 ||
    deletedVerifyRuns > 0 ||
    trimmedLogs > 0 ||
    trimmedRestoreLogs > 0 ||
    deletedAuditRows > 0 ||
    deletedDedupCatalogs > 0
  ) {
    try {
      await database.run(sql.raw('PRAGMA wal_checkpoint(TRUNCATE)'));
      checkpointed = true;
    } catch (error) {
      console.warn('Maintenance: WAL checkpoint failed:', error);
    }

    if (options.vacuum !== false) {
      try {
        const pageCount = await pragmaNumber(database, 'page_count');
        const freelistPages = await pragmaNumber(database, 'freelist_count');
        // VACUUM rewrites the whole file and holds the write lock; a running
        // backup or restore could time out on its history write. Defer it to
        // the next pass instead.
        const busy = await database.run(
          sql.raw(
            "SELECT (SELECT COUNT(*) FROM backup_history WHERE status = 'running') + (SELECT COUNT(*) FROM restore_runs WHERE status = 'running') + (SELECT COUNT(*) FROM verify_runs WHERE status IN ('running', 'waiting')) AS n"
          )
        );
        const activeWork = Number((busy.rows[0] as Record<string, unknown> | undefined)?.n ?? 0);
        if (activeWork > 0 && shouldVacuum(freelistPages, pageCount)) {
          console.log('Maintenance: VACUUM deferred (a backup or restore is running)');
        } else if (shouldVacuum(freelistPages, pageCount)) {
          const vacuumStart = Date.now();
          await database.run(sql.raw('VACUUM'));
          vacuumed = true;
          vacuumDurationMs = Date.now() - vacuumStart;
        }
      } catch (error) {
        console.warn('Maintenance: VACUUM failed:', error);
      }
    }
  }

  const result: MaintenancePassResult = {
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    retentionDays,
    keepPerBackup,
    deletedHistoryRows,
    deletedRestoreRuns,
    deletedVerifyRuns,
    trimmedLogs,
    trimmedRestoreLogs,
    deletedAuditRows,
    deletedDedupCatalogs,
    deletedDedupIndexCaches,
    deletedArchiveIndexes,
    checkpointed,
    vacuumed,
    vacuumDurationMs,
  };

  if (
    deletedHistoryRows > 0 ||
    deletedRestoreRuns > 0 ||
    deletedVerifyRuns > 0 ||
    trimmedLogs > 0 ||
    trimmedRestoreLogs > 0 ||
    deletedAuditRows > 0 ||
    deletedDedupCatalogs > 0 ||
    deletedDedupIndexCaches > 0 ||
    deletedArchiveIndexes > 0
  ) {
    console.log(
      `🧹 Maintenance: deleted ${deletedHistoryRows} history row(s), deleted ${deletedRestoreRuns} restore row(s), deleted ${deletedVerifyRuns} verify row(s), trimmed ${trimmedLogs} log(s), trimmed ${trimmedRestoreLogs} restore log(s), deleted ${deletedAuditRows} audit row(s), removed ${deletedDedupCatalogs} orphan dedup catalog(s), removed ${deletedDedupIndexCaches} dedup index cache dir(s) in ${result.durationMs} ms` +
        (vacuumed ? ` (VACUUM ${vacuumDurationMs} ms)` : '')
    );
  }

  return result;
}
