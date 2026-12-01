import fs from 'fs/promises';
import path from 'path';

/** Free space kept back on the lender's disk on top of an incoming object. */
export const DISK_SAFETY_MARGIN_BYTES = 1024 * 1024 * 1024;

export type StatfsFn = (dir: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;

const defaultStatfs: StatfsFn = (dir) => fs.statfs(dir);

/** statfs the nearest existing ancestor: the share folder may not exist yet. */
async function nearestExistingDir(dir: string): Promise<string> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      if ((await fs.stat(current)).isDirectory()) return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/** Bytes available to this user on the filesystem holding `dir`. */
export async function freeDiskBytes(dir: string, statfn: StatfsFn = defaultStatfs): Promise<number> {
  const target = await nearestExistingDir(dir);
  const stats = await statfn(target);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** Free bytes for the status endpoint; null when the filesystem cannot be read. */
export async function statusDiskFreeBytes(
  dir: string,
  statfn: StatfsFn = defaultStatfs
): Promise<number | null> {
  try {
    const free = await freeDiskBytes(dir, statfn);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

function formatGb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100} GB`;
}

/**
 * Refuse to stream `neededBytes` into `dir` unless 1 GiB stays free afterwards.
 * The message carries "No space left on device" so the UI shows the same
 * "This disk is full" guidance as a real ENOSPC.
 */
export async function assertDiskRoom(options: {
  dir: string;
  neededBytes: number;
  statfn?: StatfsFn;
  marginBytes?: number;
}): Promise<void> {
  const { dir, neededBytes, statfn, marginBytes = DISK_SAFETY_MARGIN_BYTES } = options;
  const free = await freeDiskBytes(dir, statfn);
  if (free < Math.max(0, neededBytes) + marginBytes) {
    throw new Error(
      `No space left on device: this copy needs ${formatGb(neededBytes)} plus 1 GB of safety margin, but only ${formatGb(free)} is free in the share folder.`
    );
  }
}
