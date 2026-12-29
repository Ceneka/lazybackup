import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import {
  collapsePathForCompare,
  destinationEndpointIdentity,
  destinationEndpointsMatch,
  destinationRelativePath,
  normalizeDestinationPathForCompare,
  type DestinationEndpointOptions,
  type EndpointKind,
} from './destination';
import { listDestinationScopes } from './destination-endpoints';
import { parseRestoreSnapshot, type RestoreConfigSnapshot } from './restore-snapshot';
import { parseVersionDirName } from './version-names';

/** The endpoint fields of a config (or of a run's snapshot). */
export type DestinationRef = {
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationPath?: string | null;
  /** Physical endpoint details when known (non-secret fields only). */
  destinationServer?: {
    id?: string | null;
    host?: string | null;
    port?: number | null;
    username?: string | null;
  } | null;
  destinationS3Profile?: {
    id?: string | null;
    endpoint?: string | null;
    bucket?: string | null;
  } | null;
  destinationPeer?: { id?: string | null } | null;
  /** S3 history snapshots: `<endpoint>|<bucket>` recorded when the run started. */
  destinationS3Location?: string | null;
};

function endpointOptions(ref: DestinationRef | RestoreConfigSnapshot): DestinationEndpointOptions {
  const snapshot = 'version' in ref ? ref : null;
  const destination = snapshot ? null : (ref as DestinationRef);
  return {
    destinationKind: (ref.destinationKind || 'local') as EndpointKind,
    destinationServerId: ref.destinationServerId ?? destination?.destinationServer?.id ?? null,
    destinationS3ProfileId:
      ref.destinationS3ProfileId ?? destination?.destinationS3Profile?.id ?? null,
    destinationPeerId: ref.destinationPeerId ?? destination?.destinationPeer?.id ?? null,
    destinationPath: ref.destinationPath ?? null,
    destinationServer: destination?.destinationServer ?? null,
    destinationS3Profile: destination?.destinationS3Profile ?? null,
    destinationPeer: destination?.destinationPeer ?? null,
    destinationS3Location: ref.destinationS3Location ?? null,
  };
}

export function destinationIdentityOf(ref: DestinationRef): string {
  return destinationEndpointIdentity(endpointOptions(ref));
}

/**
 * Whether a run wrote to the same physical destination endpoint as `target`.
 * Runs without a snapshot predate it: their endpoint is unknown, so callers
 * get the old path-only behaviour (`true`).
 */
export function snapshotMatchesDestination(
  snapshot: RestoreConfigSnapshot | null,
  target: DestinationRef | RestoreConfigSnapshot
): boolean {
  if (snapshot === null) return true;
  return destinationEndpointsMatch(endpointOptions(snapshot), endpointOptions(target));
}

/**
 * First path segment of `artifactPath` below the configured destination, or
 * null when it is not strictly inside it. Accepts `s3://bucket/key` too.
 */
export function entryNameUnderDestination(
  artifactPath: string,
  config: DestinationRef & { destinationPath: string }
): string | null {
  const kind = config.destinationKind || 'local';
  const base = normalizeDestinationPathForCompare({
    destinationKind: kind,
    destinationPath: config.destinationPath,
  });
  const candidate = collapsePathForCompare(
    kind === 's3'
      ? artifactPath.replace(/^s3:\/\/[^/]+\/?/, '')
      : artifactPath
  );
  const prefix = base === '' || base === '/' ? base : `${base}/`;
  if (!candidate.startsWith(prefix) || candidate.length === prefix.length) return null;
  return candidate.slice(prefix.length).split('/')[0] || null;
}

/** Remember the version folder a run is about to fill. */
export async function recordVersionPath(historyId: string, versionPath: string): Promise<void> {
  await db.update(backupHistory).set({ versionPath }).where(eq(backupHistory.id, historyId));
}

/** Forget version folders that no longer exist. Best effort. */
export async function clearVersionPaths(historyIds: readonly string[]): Promise<void> {
  if (historyIds.length === 0) return;
  await db
    .update(backupHistory)
    .set({ versionPath: null })
    .where(inArray(backupHistory.id, [...historyIds]))
    .catch((error) => console.warn(`Failed to clear version paths: ${error}`));
}

export type VersionFolderStates = {
  /** Version name → history ids of the failed/interrupted run that made it. */
  leftovers: Map<string, string[]>;
  /** Versions a run is still writing. */
  running: Set<string>;
  /**
   * Version name → earliest `start_time` (epoch ms) of a run referencing it.
   * The run that wrote the folder is the oldest one referencing it (an
   * unchanged-upload skip points at an older folder through `artifact_path`).
   */
  folderTimes: Map<string, number>;
  /** Top-level entries belonging to another config on the same physical destination+base. */
  foreign: Set<string>;
};

/**
 * Which version folders of this destination are not complete versions, plus
 * the real write instant of every folder history knows about. Only folders
 * recorded on a history row are ever listed as leftovers/running: a folder
 * without a row may be an old good version and keeps counting as one.
 */
export async function loadVersionFolderStates(
  config: DestinationRef & { id: string; destinationPath: string },
  options: { currentHistoryId?: string | null } = {}
): Promise<VersionFolderStates> {
  const rows = await db.query.backupHistory.findMany({
    where: eq(backupHistory.configId, config.id),
    columns: {
      id: true,
      status: true,
      versionPath: true,
      artifactPath: true,
      startTime: true,
      artifactRemoved: true,
      configSnapshot: true,
    },
  });
  const states: VersionFolderStates = {
    leftovers: new Map(),
    running: new Set(),
    folderTimes: new Map(),
    foreign: new Set(),
  };
  for (const row of rows) {
    const snapshot = parseRestoreSnapshot(row.configSnapshot);
    // A deleted version says nothing about a newer folder that got the same name.
    if (!row.artifactRemoved && snapshotMatchesDestination(snapshot, config)) {
      const startedAt = row.startTime?.getTime();
      if (startedAt != null && Number.isFinite(startedAt)) {
        const names = new Set<string>();
        for (const value of [row.versionPath, row.artifactPath]) {
          if (!value) continue;
          const name = entryNameUnderDestination(value, config);
          if (name && parseVersionDirName(name) !== null) names.add(name);
        }
        for (const folderName of names) {
          const previous = states.folderTimes.get(folderName);
          if (previous === undefined || startedAt < previous) {
            states.folderTimes.set(folderName, startedAt);
          }
        }
      }
    }
    if (row.id === options.currentHistoryId || !row.versionPath) continue;
    // Deleting needs proof: an unreadable snapshot is not enough here.
    if (!snapshot || !snapshotMatchesDestination(snapshot, config)) continue;
    const name = entryNameUnderDestination(row.versionPath, config);
    if (!name) continue;
    if (row.status === 'running') states.running.add(name);
    else if (row.status !== 'success') {
      states.leftovers.set(name, [...(states.leftovers.get(name) ?? []), row.id]);
    }
  }
  for (const name of states.running) states.leftovers.delete(name);
  states.foreign = await loadForeignDestinationEntries(config);
  return states;
}

/**
 * Top-level entry names under the same physical destination base that belong
 * to other backup configs (their history rows' version folders or artifacts).
 * Shared destination storage must never be deleted or counted as ours.
 */
async function loadForeignDestinationEntries(
  config: DestinationRef & { id: string; destinationPath: string }
): Promise<Set<string>> {
  const foreign = new Set<string>();
  const others = (await listDestinationScopes()).filter((scope) => scope.id !== config.id);
  if (others.length === 0) return foreign;
  const target = {
    ...endpointOptions(config),
    destinationPath: config.destinationPath,
  } as DestinationEndpointOptions & { destinationPath: string };
  const matching = others.filter((scope) => {
    const candidate = {
      ...endpointOptions(scope),
      destinationPath: scope.destinationPath,
    } as DestinationEndpointOptions & { destinationPath: string };
    return destinationRelativePath(target, candidate) === '';
  });
  if (matching.length === 0) return foreign;
  const rows = await db.query.backupHistory.findMany({
    where: inArray(
      backupHistory.configId,
      matching.map((scope) => scope.id)
    ),
    columns: { configId: true, artifactPath: true, versionPath: true },
  });
  const byId = new Map(matching.map((scope) => [scope.id, scope]));
  for (const row of rows) {
    const scope = byId.get(row.configId);
    if (!scope) continue;
    // Older rows have no version_path: derive the folder from artifact_path.
    const value = row.versionPath ?? row.artifactPath;
    if (!value) continue;
    const name = entryNameUnderDestination(value, {
      destinationKind: scope.destinationKind,
      destinationServerId: scope.destinationServerId,
      destinationS3ProfileId: scope.destinationS3ProfileId,
      destinationPeerId: scope.destinationPeerId,
      destinationPath: scope.destinationPath,
    });
    if (name) foreign.add(name);
  }
  return foreign;
}

/** Names that must not be used as an rsync `--link-dest`. Never throws. */
export async function incompleteVersionNames(
  config: DestinationRef & { id: string; destinationPath: string },
  currentHistoryId: string
): Promise<Set<string>> {
  try {
    const states = await loadVersionFolderStates(config, { currentHistoryId });
    return new Set([...states.leftovers.keys(), ...states.running]);
  } catch (error) {
    console.warn(`Failed to load version folder states: ${error}`);
    return new Set();
  }
}

/**
 * Top-level entries of the destination that belong to runs of this config
 * (version folders, archives, manifests and their chunk store), except the
 * given run. Exact names from history, so unrelated files never match.
 */
export async function ownRunEntryNames(
  config: DestinationRef & { id: string; destinationPath: string },
  options: { exceptHistoryId?: string | null } = {}
): Promise<Set<string>> {
  const rows = await db.query.backupHistory.findMany({
    where: and(eq(backupHistory.configId, config.id), eq(backupHistory.artifactRemoved, false)),
    columns: { id: true, artifactPath: true, versionPath: true, configSnapshot: true },
  });
  const names = new Set<string>();
  for (const row of rows) {
    if (row.id === options.exceptHistoryId) continue;
    const snapshot = parseRestoreSnapshot(row.configSnapshot);
    if (!snapshotMatchesDestination(snapshot, config)) continue;
    for (const value of [row.artifactPath, row.versionPath]) {
      const name = value ? entryNameUnderDestination(value, config) : null;
      if (!name) continue;
      names.add(name);
      if (snapshot?.enableDedup) names.add('.lazybackup-chunks');
    }
  }
  return names;
}
