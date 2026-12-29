import { type VersionRetentionInput } from './gfs-retention';
import {
  VERSION_DIR_PATTERN,
  selectVersionDirNamesToDeleteByPolicy,
} from './version-dirs';

export type RetentionAgeUnit = 'days' | 'months';

export type FileCandidate = {
  name: string;
  mtimeMs: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Archives LazyBackup lands: dumps, volume tars, instance packs, optional .age wrap and dedup manifests. */
export const BACKUP_ARTIFACT_NAME_RE =
  /\.(tar\.gz|sql\.gz|sqlite\.gz)(\.age)?(\.chunks\.json)?$/i;

export function isBackupArtifactFileName(name: string): boolean {
  const base = name.split(/[/\\]/).pop() || '';
  if (!base || base.startsWith('.') || base.includes('..')) return false;
  return BACKUP_ARTIFACT_NAME_RE.test(base);
}

export function maxAgeToMs(maxAge: number, unit: RetentionAgeUnit): number {
  if (unit === 'months') {
    return maxAge * 30 * DAY_MS;
  }
  return maxAge * DAY_MS;
}

/**
 * Returns names of top-level files that should be deleted:
 * keep the newest `minKeep` files always; among the rest, delete those older than max age.
 */
export function selectFilesToDelete(
  files: FileCandidate[],
  options: {
    maxAge: number;
    unit: RetentionAgeUnit;
    minKeep: number;
    nowMs?: number;
  }
): string[] {
  return planFileRetention(files, options).delete;
}

export type FileRetentionPlanItem = {
  name: string;
  mtimeMs: number;
  keep: boolean;
  reasons: string[];
};

export type FileRetentionPlan = {
  /** Newest first. */
  items: FileRetentionPlanItem[];
  delete: string[];
};

/**
 * Same age + min-keep selection as `selectFilesToDelete`, with the reason each
 * surviving file is kept. Cleanup and the retention preview share this so the
 * preview delete set is exactly what a run would remove.
 */
export function planFileRetention(
  files: FileCandidate[],
  options: {
    maxAge: number;
    unit: RetentionAgeUnit;
    minKeep: number;
    nowMs?: number;
    /** Names the source still has: never deleted, whatever their age. */
    presentAtSource?: ReadonlySet<string>;
  }
): FileRetentionPlan {
  const minKeep = Math.max(0, options.minKeep);
  const now = options.nowMs ?? Date.now();
  const cutoff = now - maxAgeToMs(options.maxAge, options.unit);

  const sortedNewestFirst = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs);
  const protectedNames = new Set(
    sortedNewestFirst.slice(0, minKeep).map((file) => file.name)
  );

  const items = sortedNewestFirst.map((file) => {
    const withinNewest = protectedNames.has(file.name);
    const young = file.mtimeMs >= cutoff;
    const atSource = options.presentAtSource?.has(file.name) ?? false;
    const keep = withinNewest || young || atSource;
    const reasons: string[] = [];
    if (keep) {
      reasons.push(
        withinNewest
          ? `within newest ${minKeep}`
          : young
            ? `younger than ${options.maxAge} ${options.unit}`
            : 'still at the source'
      );
    }
    return { name: file.name, mtimeMs: file.mtimeMs, keep, reasons };
  });

  return {
    items,
    delete: items.filter((item) => !item.keep).map((item) => item.name),
  };
}

/** Lists the top-level names the source has now; throws when it cannot. */
export type SourceNamesLister = () => Promise<ReadonlySet<string>>;

/**
 * `planFileRetention` that asks the source which files it still has, but only
 * when the age rule would delete something.
 */
export async function planFileRetentionWithSource(
  files: FileCandidate[],
  options: Omit<Parameters<typeof planFileRetention>[1], 'presentAtSource'>,
  listSourceNames?: SourceNamesLister
): Promise<FileRetentionPlan> {
  // One clock for both passes, so the second can only keep more.
  const fixed = { ...options, nowMs: options.nowMs ?? Date.now() };
  const plan = planFileRetention(files, fixed);
  if (plan.delete.length === 0 || !listSourceNames) return plan;
  return planFileRetention(files, { ...fixed, presentAtSource: await listSourceNames() });
}

export type FileCleanupResult = {
  /** Names that were really deleted. */
  deleted: string[];
  failures: string[];
  /** Files omitted because another backup config owns them. */
  omittedForeign?: string[];
};

export type PeerObjectCandidate = {
  key: string;
  mtimeMs: number;
  /**
   * Earliest `start_time` (epoch ms) among the runs referencing this object:
   * the run that wrote it (a later unchanged-skip reuses the same key).
   */
  writtenAtMs?: number | null;
};

/** Timestamp version folder names: YYYY-MM-DD_HH-mm-ss (plus `-2`, `-3`, …). */
export const PEER_VERSION_DIR_RE = VERSION_DIR_PATTERN;

export function relativeKeyUnderPrefix(key: string, prefix: string): string | null {
  const normalizedKey = key.replace(/^\/+/, '');
  const base = prefix.replace(/^\/+|\/+$/g, '');
  if (!base) return normalizedKey;
  if (normalizedKey === base) return '';
  if (normalizedKey.startsWith(`${base}/`)) return normalizedKey.slice(base.length + 1);
  return null;
}

export type PeerTopLevelArtifact = {
  key: string;
  name: string;
  mtimeMs: number;
};

/** Artifact files directly under a peer prefix (shared by cleanup and preview). */
export function listPeerTopLevelArtifacts(
  objects: PeerObjectCandidate[],
  prefix: string
): PeerTopLevelArtifact[] {
  const topLevel: PeerTopLevelArtifact[] = [];
  for (const obj of objects) {
    const rel = relativeKeyUnderPrefix(obj.key, prefix);
    if (rel == null || rel.length === 0 || rel.includes('/')) continue;
    if (!isBackupArtifactFileName(rel)) continue;
    topLevel.push({ key: obj.key, name: rel, mtimeMs: obj.mtimeMs });
  }
  return topLevel;
}

export type PeerVersionGroup = {
  name: string;
  keys: string[];
  lastModifiedMs: number;
  /** Real write instant (history `start_time` ms) when known. */
  writtenAtMs: number | null;
};

/** Timestamp version folders directly under a peer prefix. */
export function groupPeerVersionCandidates(
  objects: PeerObjectCandidate[],
  prefix: string
): PeerVersionGroup[] {
  const byVersion = new Map<
    string,
    { keys: string[]; lastModifiedMs: number; writtenAtMs: number | null }
  >();
  for (const obj of objects) {
    const rel = relativeKeyUnderPrefix(obj.key, prefix);
    if (rel == null || !rel.includes('/')) continue;
    const versionName = rel.slice(0, rel.indexOf('/'));
    if (!PEER_VERSION_DIR_RE.test(versionName)) continue;
    const group = byVersion.get(versionName) ?? {
      keys: [],
      lastModifiedMs: 0,
      writtenAtMs: null,
    };
    group.keys.push(obj.key);
    group.lastModifiedMs = Math.max(group.lastModifiedMs, obj.mtimeMs);
    if (obj.writtenAtMs != null) {
      group.writtenAtMs =
        group.writtenAtMs == null
          ? obj.writtenAtMs
          : Math.min(group.writtenAtMs, obj.writtenAtMs);
    }
    byVersion.set(versionName, group);
  }

  return [...byVersion.entries()].map(([name, group]) => ({
    name,
    keys: group.keys,
    lastModifiedMs: group.lastModifiedMs,
    writtenAtMs: group.writtenAtMs,
  }));
}

/**
 * Age + min-keep retention for peer objects directly under a prefix
 * (same semantics as S3 dump-folder cleanup).
 */
export function selectPeerKeysForFileRetention(
  objects: PeerObjectCandidate[],
  prefix: string,
  options: {
    maxAge: number;
    unit: RetentionAgeUnit;
    minKeep: number;
    nowMs?: number;
  }
): string[] {
  const topLevel = listPeerTopLevelArtifacts(objects, prefix);
  const toDeleteNames = new Set(
    selectFilesToDelete(
      topLevel.map((file) => ({ name: file.name, mtimeMs: file.mtimeMs })),
      options
    )
  );
  return topLevel.filter((file) => toDeleteNames.has(file.name)).map((file) => file.key);
}

/**
 * Keep timestamp prefixes selected by the retention policy (newest N, or the
 * smart daily/weekly/monthly union); return object keys in older versions
 * (same semantics as local/remote/S3 version cleanup).
 */
export function selectPeerKeysForVersionRetention(
  objects: PeerObjectCandidate[],
  prefix: string,
  retention: VersionRetentionInput,
  options: { timeZone?: string; protectedVersions?: Iterable<string> } = {}
): string[] {
  const versions = groupPeerVersionCandidates(objects, prefix);
  if (versions.length === 0) return [];

  const folderTimes = new Map<string, number>();
  for (const version of versions) {
    if (version.writtenAtMs != null) folderTimes.set(version.name, version.writtenAtMs);
  }
  const toDelete = new Set(
    selectVersionDirNamesToDeleteByPolicy(
      versions.map((version) => ({
        name: version.name,
        time: new Date(version.lastModifiedMs),
      })),
      retention,
      {
        timeZone: options.timeZone,
        protectedNames: options.protectedVersions,
        folderTimes,
      }
    )
  );
  return versions
    .filter((version) => toDelete.has(version.name))
    .flatMap((version) => version.keys);
}
