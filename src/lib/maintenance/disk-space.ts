import { resolveLocalBackupPath } from '@/lib/backup/destination';
import { nearestExistingDir } from '@/lib/peer/disk';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import { backupHistory } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import {
  destinationNeed,
  formatDestinationLowDiskLine,
  formatSharedLowDiskLine,
  formatTempLowDiskLine,
  planRunDiskUse,
  tempDirNeed,
  type LastRunSizes,
  type RunDiskPlan,
  type RunDiskShape,
} from './run-disk-plan';

export {
  PREFLIGHT_MIN_FREE_BYTES,
  STATUS_CRITICAL_FREE_BYTES,
  STATUS_CRITICAL_FREE_RATIO,
  STATUS_WARN_FREE_BYTES,
  STATUS_WARN_FREE_RATIO,
  diskSpaceLevel,
  formatDiskBytes,
  isDiskSpaceCritical,
  preflightThresholdBytes,
} from './disk-plan';
export type { DiskSpaceLevel } from './disk-plan';

export type DiskSpaceInfo = {
  /** Path that was statfs'd (nearest existing ancestor of the requested one). */
  path: string;
  freeBytes: number;
  totalBytes: number;
};

export type DiskStatfsResult = {
  bavail: number | bigint;
  bsize: number | bigint;
  blocks?: number | bigint;
};

export type DiskStatfsFn = (dir: string) => Promise<DiskStatfsResult>;

export const defaultDiskStatfs: DiskStatfsFn = (dir) => fs.statfs(dir);

/** Free/total bytes on the filesystem holding `dir`; null when statfs fails. */
export async function diskSpaceInfo(
  dir: string,
  statfn: DiskStatfsFn = defaultDiskStatfs
): Promise<DiskSpaceInfo | null> {
  try {
    const target = await nearestExistingDir(dir);
    const stat = await statfn(target);
    const bsize = Number(stat.bsize);
    const freeBytes = Number(stat.bavail) * bsize;
    const totalBytes = stat.blocks != null ? Number(stat.blocks) * bsize : 0;
    if (!Number.isFinite(freeBytes) || freeBytes < 0) return null;
    return {
      path: target,
      freeBytes,
      totalBytes: Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0,
    };
  } catch {
    return null;
  }
}

/** Re-export for callers that render a level label. */

export type MaintenanceDatabase = LibSQLDatabase<typeof schemaTypes>;

/** Size of the config's most recent successful run, or null. */
export async function lastSuccessfulRunSizeBytes(
  configId: string,
  database?: MaintenanceDatabase
): Promise<number | null> {
  const db = database ?? ((await import('@/lib/db')).db as MaintenanceDatabase);
  const row = await db.query.backupHistory.findFirst({
    where: and(eq(backupHistory.configId, configId), eq(backupHistory.status, 'success')),
    orderBy: [desc(backupHistory.startTime)],
    columns: { totalSize: true },
  });
  if (!row?.totalSize || row.totalSize <= 0) return null;
  return row.totalSize;
}

const STORAGE_PATH = () => process.env.BACKUP_STORAGE_PATH || './backups';

/** Sizes of the config's most recent successful run (one query), or null. */
export async function lastSuccessfulRunSizes(
  configId: string,
  database?: MaintenanceDatabase
): Promise<LastRunSizes | null> {
  const db = database ?? ((await import('@/lib/db')).db as MaintenanceDatabase);
  const row = await db.query.backupHistory.findFirst({
    where: and(eq(backupHistory.configId, configId), eq(backupHistory.status, 'success')),
    orderBy: [desc(backupHistory.startTime)],
    columns: { totalSize: true, transferredSize: true, artifactSize: true },
  });
  return row ?? null;
}

export type DiskDeviceFn = (dir: string) => Promise<number | bigint | null>;

const defaultDiskDevice: DiskDeviceFn = async (dir) => (await fs.stat(dir)).dev;

/**
 * Preflight for a backup run. The run's shape decides how it uses this host's
 * temp dir (none / stream / stage, see `planRunDiskUse`) and how much a local
 * destination grows. Returns one `Low disk space:` line per tight filesystem
 * (one line when the temp dir and the destination share it), or an empty
 * string. Warning only: never fails a run.
 */
export async function buildDiskSpacePreflightWarning(
  config: {
    id: string;
    destinationKind?: string | null;
    destinationPath?: string | null;
  },
  options: {
    /** Run shape; omitted → treated as a staged archive (the conservative rule). */
    shape?: RunDiskShape;
    /** Local SQLite source file: its size estimates the snapshot in the temp dir. */
    sqliteSourcePath?: string | null;
    database?: MaintenanceDatabase;
    statfn?: DiskStatfsFn;
    devfn?: DiskDeviceFn;
    tmpDir?: string;
  } = {}
): Promise<string> {
  let last: LastRunSizes | null = null;
  try {
    last = await lastSuccessfulRunSizes(config.id, options.database);
  } catch {
    // The preflight never fails a run.
  }
  const plan: RunDiskPlan = options.shape
    ? planRunDiskUse(options.shape)
    : { temp: 'stage', stage: 'archive', destination: 'archive' };

  let sqliteSnapshotBytes: number | null = null;
  if (plan.stage === 'sqlite-snapshot' && options.sqliteSourcePath?.trim()) {
    sqliteSnapshotBytes = await fs
      .stat(options.sqliteSourcePath.trim())
      .then((st) => st.size)
      .catch(() => null);
  }

  const tempNeed = tempDirNeed(plan, last, { sqliteSnapshotBytes });
  const destinationDir =
    config.destinationKind === 'local' && config.destinationPath?.trim()
      ? resolveLocalBackupPath(config.destinationPath.trim())
      : null;
  const destNeed = destinationDir ? destinationNeed(plan, last) : null;

  const [tempUsage, destUsage] = await Promise.all([
    tempNeed ? diskSpaceInfo(options.tmpDir ?? os.tmpdir(), options.statfn) : null,
    destinationDir ? diskSpaceInfo(destinationDir, options.statfn) : null,
  ]);

  if (tempNeed && tempUsage && destNeed && destUsage) {
    const devfn = options.devfn ?? defaultDiskDevice;
    const [tempDev, destDev] = await Promise.all([
      devfn(tempUsage.path).catch(() => null),
      devfn(destUsage.path).catch(() => null),
    ]);
    if (tempDev != null && destDev != null && String(tempDev) === String(destDev)) {
      if (tempUsage.freeBytes >= tempNeed.bytes + destNeed.bytes) return '';
      return formatSharedLowDiskLine({
        path: tempUsage.path,
        freeBytes: tempUsage.freeBytes,
        temp: tempNeed,
        destination: destNeed,
        plan,
      });
    }
  }

  const lines: string[] = [];
  if (tempNeed && tempUsage && tempUsage.freeBytes < tempNeed.bytes) {
    lines.push(
      formatTempLowDiskLine({
        path: tempUsage.path,
        freeBytes: tempUsage.freeBytes,
        need: tempNeed,
        plan,
      })
    );
  }
  if (destNeed && destUsage && destUsage.freeBytes < destNeed.bytes) {
    lines.push(
      formatDestinationLowDiskLine({
        path: destUsage.path,
        freeBytes: destUsage.freeBytes,
        need: destNeed,
      })
    );
  }
  return lines.join('\n');
}

export type DiskSpaceSnapshot = {
  storage: { path: string; info: DiskSpaceInfo | null };
  tmp: { path: string; info: DiskSpaceInfo | null };
};

/** Status page: free/total for the backup storage root and the host temp dir. */
export async function gatherDiskSpaceSnapshot(
  options: { statfn?: DiskStatfsFn; tmpDir?: string; storagePath?: string } = {}
): Promise<DiskSpaceSnapshot> {
  const storagePath = options.storagePath ?? STORAGE_PATH();
  const tmpPath = options.tmpDir ?? os.tmpdir();
  const [storage, tmp] = await Promise.all([
    diskSpaceInfo(storagePath, options.statfn),
    diskSpaceInfo(tmpPath, options.statfn),
  ]);
  return { storage: { path: storagePath, info: storage }, tmp: { path: tmpPath, info: tmp } };
}

/** Metrics: free/total bytes on the backup storage root (statfs only). */
export async function storageDiskSpace(
  options: { statfn?: DiskStatfsFn; storagePath?: string } = {}
): Promise<DiskSpaceInfo | null> {
  return diskSpaceInfo(options.storagePath ?? STORAGE_PATH(), options.statfn);
}
