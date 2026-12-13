import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  normalizeVersionRetention,
  selectVersionsToKeepWithReasons,
  sortVersionCandidatesNewestFirst,
  versionCalendar,
  type VersionCandidate,
  type VersionRetentionInput,
  type VersionRetentionPolicy,
} from './gfs-retention';
import { DEFAULT_TIMEZONE } from '@/lib/cron/format';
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

export type VersionRetentionPlanItem = {
  name: string;
  /** Calendar day carried by the folder name (YYYY-MM-DD), when parseable. */
  date: string | null;
  keep: boolean;
  /** Why the item survives (`newest`, `daily 2026-12-10`, `within newest 5`, …). */
  reasons: string[];
};

export type VersionRetentionPlan = {
  mode: VersionRetentionPolicy['mode'];
  /** Newest first. */
  items: VersionRetentionPlanItem[];
  keep: string[];
  delete: string[];
};

function asVersionCandidate(value: VersionDirCandidate): VersionCandidate {
  return typeof value === 'string' ? { name: value } : value;
}

function calendarDay(version: VersionCandidate, timeZone: string): string | null {
  const calendar = versionCalendar(version, timeZone);
  if (calendar) return calendar.day;
  const time = version.time;
  if (time == null) return null;
  const date = time instanceof Date ? time : new Date(time);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * One plan for every retention mode: which versions survive, the total
 * keep/delete sets and the rule that kept each one. `cleanup*` deletion and the
 * retention preview both read this, so a preview cannot disagree with a run.
 */
export function planVersionRetention(
  versions: readonly VersionDirCandidate[],
  retention: VersionRetentionInput,
  options: VersionDirRetentionOptions = {}
): VersionRetentionPlan {
  const policy = normalizeVersionRetention(retention);
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;
  const candidates = versions
    .map(asVersionCandidate)
    .filter((version) => parseVersionDirName(version.name) !== null);

  if (policy.mode === 'count') {
    return planCountRetention(
      candidates.map((version) => version.name),
      policy.versionsToKeep,
      options.protectedNames,
      timeZone
    );
  }

  const sorted = sortVersionCandidatesNewestFirst(candidates);
  const kept = selectVersionsToKeepWithReasons(sorted, policy, timeZone);
  const protectedNames = new Set(options.protectedNames ?? []);
  const available = new Set(sorted.map((version) => version.name));
  for (const name of protectedNames) {
    if (available.has(name) && !kept.has(name)) kept.set(name, ['just written']);
  }
  const items = sorted.map((version) => ({
    name: version.name,
    date: calendarDay(version, timeZone),
    keep: kept.has(version.name),
    reasons: kept.get(version.name) ?? [],
  }));
  return {
    mode: 'gfs',
    items,
    keep: items.filter((item) => item.keep).map((item) => item.name),
    delete: items.filter((item) => !item.keep).map((item) => item.name),
  };
}

function planCountRetention(
  names: readonly string[],
  versionsToKeep: number,
  protectedNames: Iterable<string> = [],
  timeZone: string = DEFAULT_TIMEZONE
): VersionRetentionPlan {
  const sorted = names
    .filter((name) => parseVersionDirName(name) !== null)
    .sort(compareVersionDirNames)
    .reverse();
  const keepLimit = Math.max(0, versionsToKeep);
  const newest = new Set(sorted.slice(0, keepLimit));
  const keep = new Set(newest);
  const protectedSet = new Set(protectedNames);
  for (const name of protectedSet) {
    if (sorted.includes(name)) keep.add(name);
  }
  const reasonsFor = (name: string): string[] => {
    const reasons: string[] = [];
    if (newest.has(name)) reasons.push(`within newest ${keepLimit}`);
    if (protectedSet.has(name) && !newest.has(name) && keep.has(name)) {
      reasons.push('just written');
    }
    return reasons;
  };
  const items = sorted.map((name) => ({
    name,
    date: calendarDay({ name }, timeZone),
    keep: keep.has(name),
    reasons: reasonsFor(name),
  }));
  return {
    mode: 'count',
    items,
    keep: items.filter((item) => item.keep).map((item) => item.name),
    delete: items.filter((item) => !item.keep).map((item) => item.name),
  };
}

/** Version folder names directly under `baseDir`, newest-agnostic. */
export async function listLocalVersionDirs(
  baseDir: string
): Promise<{ exists: boolean; names: string[] }> {
  const expandedBaseDir = path.resolve(expandHome(baseDir));
  try {
    const entries = await fs.readdir(expandedBaseDir, { withFileTypes: true });
    return {
      exists: true,
      names: entries
        .filter((entry) => entry.isDirectory() && parseVersionDirName(entry.name) !== null)
        .map((entry) => entry.name),
    };
  } catch {
    return { exists: false, names: [] };
  }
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
  return planVersionRetention(versions, retention, options).delete;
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
  return planCountRetention(names, versionsToKeep, protectedNames).delete;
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
    const listing = await listLocalVersionDirs(expandedBaseDir);
    if (!listing.exists) {
      console.log(`Directory does not exist, skipping cleanup: ${expandedBaseDir}`);
      return [];
    }

    const toDelete = selectVersionDirNamesToDeleteByPolicy(
      listing.names,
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
