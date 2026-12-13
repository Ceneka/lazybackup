import fs from 'fs/promises';
import path from 'path';

/** Free space kept back on the host on top of an incoming object's size. */
export const DISK_SAFETY_MARGIN_BYTES = 1024 * 1024 * 1024;

export type StatfsResult = {
  bavail: number | bigint;
  bsize: number | bigint;
  /** Total inodes on the filesystem (optional: not every statfs reports it). */
  files?: number | bigint;
  /** Free inodes (optional, see assertInodesHaveRoom). */
  ffree?: number | bigint;
};
export type StatfsFn = (dir: string) => Promise<StatfsResult>;

/** Refused when the host lacks free disk space for an incoming peer object. */
export class PeerDiskFullError extends Error {
  status = 507;
  constructor(message: string) {
    super(message);
    this.name = 'PeerDiskFullError';
  }
}

export const defaultStatfs: StatfsFn = (dir) => fs.statfs(dir);

/** statfs the nearest existing ancestor (the target dir may not exist yet). */
export async function nearestExistingDir(dir: string): Promise<string> {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const st = await fs.stat(current);
      if (st.isDirectory()) return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/** Bytes available to unprivileged writers on the filesystem holding `dir`. */
export async function freeDiskBytes(
  dir: string,
  statfn: StatfsFn = defaultStatfs
): Promise<number> {
  const target = await nearestExistingDir(dir);
  const st = await statfn(target);
  return Number(st.bavail) * Number(st.bsize);
}

function formatBytes(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100} GB`;
}

/**
 * Refuse an incoming write of `neededBytes` unless the filesystem keeps a
 * 1 GiB safety margin free afterwards.
 */
export async function assertDiskHasRoom(options: {
  dir: string;
  neededBytes: number;
  statfn?: StatfsFn;
  marginBytes?: number;
}): Promise<void> {
  const { dir, neededBytes, statfn, marginBytes = DISK_SAFETY_MARGIN_BYTES } = options;
  const free = await freeDiskBytes(dir, statfn);
  const required = Math.max(0, neededBytes) + marginBytes;
  if (free < required) {
    throw new PeerDiskFullError(
      `Host disk is full: this upload needs ${formatBytes(neededBytes)} plus 1 GB of safety margin, but only ${formatBytes(free)} is free on the host.`
    );
  }
}

/** Free inodes kept back on the host after an incoming write (directories count too). */
export const INODE_SAFETY_FLOOR = 10_000;

/**
 * Refuse a write that would leave fewer than INODE_SAFETY_FLOOR free inodes on
 * the filesystem. Skipped gracefully when statfs does not expose inode counts
 * (`files` 0/absent, or `ffree` absent), e.g. some FUSE and network mounts.
 */
export async function assertInodesHaveRoom(options: {
  dir: string;
  neededInodes: number;
  statfn?: StatfsFn;
  floor?: number;
}): Promise<void> {
  const { dir, neededInodes, statfn, floor = INODE_SAFETY_FLOOR } = options;
  const target = await nearestExistingDir(dir);
  let st: StatfsResult;
  try {
    st = await (statfn ?? defaultStatfs)(target);
  } catch {
    return; // statfs unavailable: the byte check above still applies
  }
  if (st.ffree == null || st.files == null || Number(st.files) <= 0) return;
  const free = Number(st.ffree);
  if (free - Math.max(0, neededInodes) < floor) {
    throw new PeerDiskFullError(
      `Host is out of inodes: this upload needs ${Math.max(0, neededInodes)} more, and only ${free} are free (${floor} are kept in reserve). Free space on the host or delete old backups.`
    );
  }
}
