import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import {
  collapsePathForCompare,
  destinationEndpointIdentity,
  normalizeDestinationPathForCompare,
} from './destination';
import { parseRestoreSnapshot, type RestoreConfigSnapshot } from './restore-snapshot';

/** The endpoint fields of a config (or of a run's snapshot). */
export type DestinationRef = {
  destinationKind?: string | null;
  destinationServerId?: string | null;
  destinationS3ProfileId?: string | null;
  destinationPeerId?: string | null;
  destinationServer?: { id: string } | null;
  destinationS3Profile?: { id: string } | null;
  destinationPeer?: { id: string } | null;
};

export function destinationIdentityOf(ref: DestinationRef): string {
  return destinationEndpointIdentity({
    destinationKind: ref.destinationKind,
    destinationServerId: ref.destinationServerId ?? ref.destinationServer?.id,
    destinationS3ProfileId: ref.destinationS3ProfileId ?? ref.destinationS3Profile?.id,
    destinationPeerId: ref.destinationPeerId ?? ref.destinationPeer?.id,
  });
}

/**
 * Whether a run wrote to `identity`. Runs without a snapshot predate it: their
 * endpoint is unknown, so callers get the old path-only behaviour (`true`).
 */
export function snapshotMatchesDestination(
  snapshot: RestoreConfigSnapshot | null,
  identity: string
): boolean {
  return snapshot === null || destinationEndpointIdentity(snapshot) === identity;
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
};

/**
 * Which version folders of this destination are not complete versions. Only
 * folders recorded on a history row are ever listed here: a folder without a
 * row may be an old good version and keeps counting as one.
 */
export async function loadVersionFolderStates(
  config: DestinationRef & { id: string; destinationPath: string },
  options: { currentHistoryId?: string | null } = {}
): Promise<VersionFolderStates> {
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, config.id),
      ne(backupHistory.status, 'success'),
      isNotNull(backupHistory.versionPath)
    ),
    columns: { id: true, status: true, versionPath: true, configSnapshot: true },
  });
  const identity = destinationIdentityOf(config);
  const states: VersionFolderStates = { leftovers: new Map(), running: new Set() };
  for (const row of rows) {
    if (row.id === options.currentHistoryId || !row.versionPath) continue;
    const snapshot = parseRestoreSnapshot(row.configSnapshot);
    // Deleting needs proof: an unreadable snapshot is not enough here.
    if (!snapshot || destinationEndpointIdentity(snapshot) !== identity) continue;
    const name = entryNameUnderDestination(row.versionPath, config);
    if (!name) continue;
    if (row.status === 'running') states.running.add(name);
    else states.leftovers.set(name, [...(states.leftovers.get(name) ?? []), row.id]);
  }
  for (const name of states.running) states.leftovers.delete(name);
  return states;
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
  const identity = destinationIdentityOf(config);
  const names = new Set<string>();
  for (const row of rows) {
    if (row.id === options.exceptHistoryId) continue;
    const snapshot = parseRestoreSnapshot(row.configSnapshot);
    if (!snapshotMatchesDestination(snapshot, identity)) continue;
    for (const value of [row.artifactPath, row.versionPath]) {
      const name = value ? entryNameUnderDestination(value, config) : null;
      if (!name) continue;
      names.add(name);
      if (snapshot?.enableDedup) names.add('.lazybackup-chunks');
    }
  }
  return names;
}
