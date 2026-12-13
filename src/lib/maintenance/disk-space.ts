import { resolveLocalBackupPath } from '@/lib/backup/destination';
import { nearestExistingDir } from '@/lib/peer/disk';
import type { LibSQLDatabase } from 'drizzle-orm/libsql';
import type * as schemaTypes from '@/lib/db/schema';
import { backupHistory } from '@/lib/db/schema';
import { and, desc, eq } from 'drizzle-orm';
import fs from 'fs/promises';
import os from 'os';
import { formatLowDiskSpaceLine, isLowOnDiskSpace } from './disk-plan';

export {
  PREFLIGHT_MIN_FREE_BYTES,
  STATUS_CRITICAL_FREE_BYTES,
  STATUS_CRITICAL_FREE_RATIO,
  STATUS_WARN_FREE_BYTES,
  STATUS_WARN_FREE_RATIO,
  diskSpaceLevel,
  formatDiskBytes,
  formatLowDiskSpaceLine,
  isDiskSpaceCritical,
  isLowOnDiskSpace,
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

/**
 * Preflight for a backup run: statfs the host temp dir (staging for archives)
 * and, for a local destination, its filesystem. Returns one `Low disk space:`
 * line per tight filesystem, or an empty string.
 */
export async function buildDiskSpacePreflightWarning(
  config: {
    id: string;
    destinationKind?: string | null;
    destinationPath?: string | null;
  },
  options: {
    database?: MaintenanceDatabase;
    statfn?: DiskStatfsFn;
    tmpDir?: string;
  } = {}
): Promise<string> {
  let lastSuccessBytes: number | null = null;
  try {
    lastSuccessBytes = await lastSuccessfulRunSizeBytes(config.id, options.database);
  } catch {
    // The preflight never fails a run.
  }

  const targets: Array<{ label: string; dir: string }> = [
    { label: 'temp dir', dir: options.tmpDir ?? os.tmpdir() },
  ];
  if (config.destinationKind === 'local' && config.destinationPath?.trim()) {
    targets.push({
      label: 'destination',
      dir: resolveLocalBackupPath(config.destinationPath.trim()),
    });
  }

  const lines: string[] = [];
  for (const target of targets) {
    const usage = await diskSpaceInfo(target.dir, options.statfn);
    if (!usage) continue;
    if (!isLowOnDiskSpace(usage.freeBytes, lastSuccessBytes)) continue;
    lines.push(
      formatLowDiskSpaceLine({
        path: usage.path,
        freeBytes: usage.freeBytes,
        lastSuccessBytes,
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
