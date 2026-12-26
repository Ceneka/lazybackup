import { PEER_UPLOAD_TEMP_PREFIX } from '@/lib/peer/capped-body';
import type { Dirent } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

/** Temp entries older than this are crash leftovers, not work in progress. */
export const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Prefixes of directories LazyBackup creates under `os.tmpdir()`:
 * `mkdtemp(path.join(os.tmpdir(), 'lazybackup-…'))` everywhere, plus the SSH
 * ControlMaster sockets (`lbcm-`), Bro recall downloads (`lb-recall-`) and
 * legacy peer upload temps.
 */
export const LAZYBACKUP_TEMP_PREFIXES = [
  'lazybackup-',
  'lbcm-',
  'lb-recall-',
  PEER_UPLOAD_TEMP_PREFIX,
] as const;

/**
 * `lazybackup-ssh` is a persistent, mode-0700 home for temporary SSH
 * identities — never a crash leftover. Individual files inside are cleaned by
 * the SSH code itself.
 */
export const PERSISTENT_TEMP_NAMES = new Set(['lazybackup-ssh']);

/**
 * Exactly what `prepareDirectLocalArtifact` writes into a destination:
 * `.<archive>.<16 hex>.partial`, where the archive is a volume (`.tar.gz`), a
 * SQL dump (`.sql.gz`) or a SQLite snapshot (`.sqlite.gz`). The storage root
 * also holds mirrors of user folders, whose own `.partial` files must survive.
 */
export const PARTIAL_ARCHIVE_RE =
  /^\.[^/]+\.(?:tar|sql|sqlite)\.gz\.[0-9a-f]{16}\.partial$/;

/** Bounded depth for the `.partial` walk; deeper trees are left alone. */
export const PARTIAL_WALK_MAX_DEPTH = 6;

/** When this process started: whatever it wrote may belong to a run in progress. */
export function processStartMs(): number {
  return Date.now() - process.uptime() * 1000;
}

export type TempSweepResult = {
  tempDirsRemoved: number;
  partialFilesRemoved: number;
  skippedSymlinks: number;
};

export function isLazybackupTempName(name: string): boolean {
  if (PERSISTENT_TEMP_NAMES.has(name)) return false;
  return LAZYBACKUP_TEMP_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** Newest mtime of the entry itself and its direct children (bounded, lstat). */
async function newestMtimeMs(fullPath: string, isDirectory: boolean): Promise<number> {
  const stat = await fs.lstat(fullPath);
  let newest = stat.mtimeMs;
  if (!isDirectory) return newest;

  let children: string[] = [];
  try {
    children = await fs.readdir(fullPath);
  } catch {
    return newest;
  }
  for (const child of children) {
    try {
      const childStat = await fs.lstat(path.join(fullPath, child));
      if (childStat.mtimeMs > newest) newest = childStat.mtimeMs;
    } catch {
      // Vanished mid-sweep.
    }
  }
  return newest;
}

/** Delete stale LazyBackup temp dirs directly under `tmpDir`. */
async function sweepTempRoot(
  tmpDir: string,
  maxAgeMs: number,
  nowMs: number,
  liveSinceMs: number
): Promise<Pick<TempSweepResult, 'tempDirsRemoved' | 'skippedSymlinks'>> {
  let tempDirsRemoved = 0;
  let skippedSymlinks = 0;

  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(tmpDir, { withFileTypes: true });
  } catch {
    return { tempDirsRemoved, skippedSymlinks };
  }

  for (const entry of entries) {
    if (!isLazybackupTempName(entry.name)) continue;
    const fullPath = path.join(tmpDir, entry.name);
    try {
      const stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (!stat.isDirectory() && !stat.isFile()) continue;
      if (stat.ctimeMs >= liveSinceMs) continue;
      const newest = await newestMtimeMs(fullPath, stat.isDirectory());
      if (nowMs - newest < maxAgeMs) continue;
      await fs.rm(fullPath, { recursive: true, force: true });
      tempDirsRemoved += 1;
    } catch {
      // Already gone or not ours to remove.
    }
  }

  return { tempDirsRemoved, skippedSymlinks };
}

/** Delete stale `.<name>.<random>.partial` files under the storage root. */
async function sweepPartialFiles(
  root: string,
  maxAgeMs: number,
  nowMs: number,
  liveSinceMs: number
): Promise<Pick<TempSweepResult, 'partialFilesRemoved' | 'skippedSymlinks'>> {
  let partialFilesRemoved = 0;
  let skippedSymlinks = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > PARTIAL_WALK_MAX_DEPTH) return;
    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      // peers/ has its own `.incoming` sweep (and a live mailbox).
      if (depth === 0 && entry.name === 'peers' && entry.isDirectory()) continue;
      if (entry.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!PARTIAL_ARCHIVE_RE.test(entry.name)) continue;
      try {
        const stat = await fs.lstat(fullPath);
        if (!stat.isFile()) continue;
        if (stat.ctimeMs >= liveSinceMs) continue;
        if (nowMs - stat.mtimeMs < maxAgeMs) continue;
        await fs.unlink(fullPath);
        partialFilesRemoved += 1;
      } catch {
        // Raced with a runner that committed the archive.
      }
    }
  }

  await walk(root, 0);
  return { partialFilesRemoved, skippedSymlinks };
}

/**
 * Startup hygiene: a crash can leave plaintext instance tarballs, dumps,
 * decrypted trees or staged archives in `os.tmpdir()`, and aborted local
 * landings as `.partial` files inside the backup storage root.
 *
 * Only names LazyBackup itself produces are touched, only when their newest
 * mtime is older than `maxAgeMs`, and symlinks are never followed.
 *
 * Production callers pass `liveSinceMs: processStartMs()`: a run in progress can
 * leave its staged archive untouched for hours (a slow upload reads it), and a
 * copied tree keeps old mtimes, so age alone cannot tell it from a leftover.
 * Nothing created or changed since then is removed; the next start sweeps it.
 */
export async function sweepStaleAppTemps(options: {
  tmpDir?: string;
  storageRoot?: string;
  maxAgeMs?: number;
  nowMs?: number;
  /** Entries changed (ctime) at or after this moment are kept. */
  liveSinceMs?: number;
} = {}): Promise<TempSweepResult> {
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const storageRoot = options.storageRoot ?? (process.env.BACKUP_STORAGE_PATH || './backups');
  const maxAgeMs = options.maxAgeMs ?? STALE_TEMP_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const liveSinceMs = options.liveSinceMs ?? Number.POSITIVE_INFINITY;

  const temp = await sweepTempRoot(tmpDir, maxAgeMs, nowMs, liveSinceMs);
  let partial: Pick<TempSweepResult, 'partialFilesRemoved' | 'skippedSymlinks'> = {
    partialFilesRemoved: 0,
    skippedSymlinks: 0,
  };
  try {
    partial = await sweepPartialFiles(path.resolve(storageRoot), maxAgeMs, nowMs, liveSinceMs);
  } catch {
    // An unwritable/unmounted storage root must not fail startup.
  }

  return {
    tempDirsRemoved: temp.tempDirsRemoved,
    partialFilesRemoved: partial.partialFilesRemoved,
    skippedSymlinks: temp.skippedSymlinks + partial.skippedSymlinks,
  };
}
