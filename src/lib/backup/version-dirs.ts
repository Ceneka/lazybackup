import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  normalizeVersionRetention,
  selectVersionsToKeep,
  type VersionCandidate,
  type VersionRetentionInput,
} from './gfs-retention';
import {
  compareVersionDirNames,
  formatVersionDirName,
  parseVersionDirName,
} from './version-names';

export {
  VERSION_DIR_BASE_PATTERN,
  VERSION_DIR_PATTERN,
  compareVersionDirNames,
  formatVersionDirName,
  formatVersionTimestamp,
  parseVersionDirName,
  type ParsedVersionDirName,
} from './version-names';

export type VersionDirRetentionOptions = {
  /** The folder this run just wrote (or reused): never delete it. */
  protectedNames?: Iterable<string>;
  /** App timezone for GFS calendar boundaries. */
  timeZone?: string;
};

export type VersionDirCandidate = string | VersionCandidate;

function asVersionCandidate(value: VersionDirCandidate): VersionCandidate {
  return typeof value === 'string' ? { name: value } : value;
}

/**
 * Names to delete for either retention mode, so count and smart (GFS)
 * pruning share one implementation. Count mode delegates to the historical
 * newest-N selection; GFS keeps the union of daily/weekly/monthly picks.
 */
export function selectVersionDirNamesToDeleteByPolicy(
  versions: readonly VersionDirCandidate[],
  retention: VersionRetentionInput,
  options: VersionDirRetentionOptions = {}
): string[] {
  const policy = normalizeVersionRetention(retention);
  const versionCandidates = versions
    .map(asVersionCandidate)
    .filter((version) => parseVersionDirName(version.name) !== null);
  const names = versionCandidates.map((version) => version.name);

  if (policy.mode === 'count') {
    return selectVersionDirNamesToDelete(names, policy.versionsToKeep, options.protectedNames);
  }

  const keep = new Set(
    selectVersionsToKeep(versionCandidates, policy, options.timeZone)
  );
  const available = new Set(names);
  for (const name of options.protectedNames ?? []) {
    if (available.has(name)) keep.add(name);
  }
  return names.sort(compareVersionDirNames).reverse().filter((name) => !keep.has(name));
}

/**
 * Names to delete when keeping the newest `versionsToKeep` version folders.
 * `protectedNames` (the folder this run just wrote) are never deleted: a clock
 * jump or a future-named folder must not make retention remove the fresh copy
 * and report success.
 */
export function selectVersionDirNamesToDelete(
  names: readonly string[],
  versionsToKeep: number,
  protectedNames: Iterable<string> = []
): string[] {
  const keep = Math.max(0, versionsToKeep);
  const versionNames = names.filter((name) => parseVersionDirName(name) !== null);
  const sorted = [...versionNames].sort(compareVersionDirNames).reverse();
  const keepSet = new Set(sorted.slice(0, keep));
  // Normally the current folder is inside the newest `keep` and costs no extra
  // slot. Only a clock-skewed/future-named folder makes it fall outside; keep
  // it anyway rather than delete the backup that just finished.
  const available = new Set(versionNames);
  for (const name of protectedNames) {
    if (available.has(name)) keepSet.add(name);
  }
  return sorted.filter((name) => !keepSet.has(name));
}

/**
 * The newest version folder older than `currentName`, or null. Used as the
 * rsync `--link-dest` so a new version hard-links unchanged files from it.
 * Around a DST fall-back the name order can disagree with real time; picking a
 * neighbor is still safe because `--link-dest` only hard-links identical files.
 */
export function pickPreviousVersionName(
  names: readonly string[],
  currentName: string
): string | null {
  if (!parseVersionDirName(currentName)) return null;
  const older = names
    .filter((name) => name !== currentName && parseVersionDirName(name) !== null)
    .filter((name) => compareVersionDirNames(name, currentName) < 0)
    .sort(compareVersionDirNames);
  return older.length > 0 ? older[older.length - 1]! : null;
}

/** `../<previous version>` for a freshly created local version folder, or null. */
export async function findLocalLinkDest(versionDir: string): Promise<string | null> {
  try {
    const parent = path.dirname(versionDir);
    const entries = await fs.readdir(parent, { withFileTypes: true });
    const names = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    const previous = pickPreviousVersionName(names, path.basename(versionDir));
    return previous ? `../${previous}` : null;
  } catch {
    return null;
  }
}

function expandHome(value: string): string {
  if (!value.startsWith('~')) return value;
  return value.replace(/^~(?=\/|$)/, process.env.HOME || os.homedir());
}

/**
 * Create a new version folder under `baseDir`, appending `-2`, `-3`, … when a
 * folder for the same second already exists. `mkdir` (not `-p`) is the
 * existence check, so two concurrent runs cannot pick the same name.
 */
export async function createUniqueLocalVersionDir(
  baseDir: string,
  timestamp: string
): Promise<string> {
  const expandedBase = path.resolve(expandHome(baseDir));
  await fs.mkdir(expandedBase, { recursive: true });

  for (let ordinal = 1; ordinal <= 10_000; ordinal += 1) {
    const candidate = path.join(expandedBase, formatVersionDirName(timestamp, ordinal));
    try {
      await fs.mkdir(candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }

  throw new Error(
    `Could not allocate a unique backup version folder under ${expandedBase} for ${timestamp}`
  );
}

/**
 * Delete local version folders outside the retention policy (newest N, or the
 * smart daily/weekly/monthly union). Returns the deleted absolute paths so
 * callers can flag their history rows as removed.
 */
export async function cleanupLocalVersionDirs(
  baseDir: string,
  retention: VersionRetentionInput,
  options: VersionDirRetentionOptions = {}
): Promise<string[]> {
  try {
    const expandedBaseDir = path.resolve(expandHome(baseDir));
    const exists = await fs
      .access(expandedBaseDir)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      console.log(`Directory does not exist, skipping cleanup: ${expandedBaseDir}`);
      return [];
    }

    const entries = await fs.readdir(expandedBaseDir, { withFileTypes: true });
    const versionDirs = entries
      .filter((entry) => entry.isDirectory() && parseVersionDirName(entry.name) !== null)
      .map((entry) => entry.name);

    const toDelete = selectVersionDirNamesToDeleteByPolicy(
      versionDirs,
      retention,
      options
    );
    const deleted: string[] = [];

    for (const dir of toDelete) {
      const fullPath = path.join(expandedBaseDir, dir);
      console.log(`Deleting old backup version: ${dir}`);
      await fs.rm(fullPath, { recursive: true, force: true });
      deleted.push(fullPath);
    }

    return deleted;
  } catch (error) {
    console.error(`Error cleaning up old backup versions: ${error}`);
    return [];
  }
}
