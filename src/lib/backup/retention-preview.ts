import { listVersionPrefixes, listS3TopLevelArtifacts, type S3ProfileConfig } from '@/lib/s3';
import { listRemoteArtifactFiles } from '@/lib/ssh/ephemeral';
import {
  groupPeerVersionCandidates,
  listPeerTopLevelArtifacts,
  planFileRetentionWithSource,
  type FileCandidate,
  type RetentionAgeUnit,
} from './file-retention';
import {
  shouldPruneVersions,
  versionRetentionPolicyFromConfig,
  type VersionRetentionPolicy,
} from './gfs-retention';
import { normalizeS3Prefix } from './destination';
import { expandLocalPath } from './local-paths';
import { listLocalArtifactFiles } from './retention-list';
import type { RetentionConfig } from './retention-apply';
import { listSourceFileNames } from './source-file-names';
import { loadVersionFolderStates } from './version-folders';
import { listRemoteVersionDirNames } from './remote-version-dirs';
import { listLocalVersionDirs, planVersionRetention, type VersionDirCandidate } from './version-dirs';
import type { RetentionPolicyInput } from './schema';

/** Hard cap on returned items; totals still reflect the whole destination. */
export const MAX_RETENTION_PREVIEW_ITEMS = 2000;

/** `count`/`gfs` = version folders; `files` = age-based file retention. */
export type RetentionPreviewMode = 'count' | 'gfs' | 'files' | 'none';

export type RetentionPreviewItem = {
  /** Version folder name, S3/Bro prefix segment, or file name. */
  name: string;
  /** Version calendar day (YYYY-MM-DD); ISO mtime for age-based files. */
  date: string | null;
  keep: boolean;
  /** Rules that keep the item (`newest`, `daily 2026-12-10`, …). */
  reasons: string[];
};

export type RetentionPreview = {
  supported: boolean;
  destinationKind: string;
  mode: RetentionPreviewMode | null;
  timeZone: string;
  /** Totals for the whole destination, even when `items` is capped. */
  keepCount: number;
  deleteCount: number;
  /** Newest first, capped at MAX_RETENTION_PREVIEW_ITEMS. */
  items: RetentionPreviewItem[];
  truncated: boolean;
  /** Non-fatal problems (missing directory, partial remote listing). */
  warnings: string[];
  /** Why a preview is unsupported or would not delete anything. */
  reason?: string;
  policy: {
    versionRetention: VersionRetentionPolicy | null;
    fileRetention: { maxAge: number; unit: RetentionAgeUnit; minKeep: number } | null;
  };
};

export type RetentionPreviewConfig = RetentionConfig & {
  /** Caller converts the stored S3 row with `toS3ProfileConfig`. */
  destinationS3ProfileConfig?: S3ProfileConfig | null;
};

export type RetentionPreviewOptions = {
  /** Override the app timezone setting (tests, or a caller that already read it). */
  timeZone?: string;
};

type RetentionPolicyFromConfig = {
  enableVersioning?: boolean | null;
  versionsToKeep?: number | null;
  versionRetentionMode?: string | null;
  gfsKeepDaily?: number | null;
  gfsKeepWeekly?: number | null;
  gfsKeepMonthly?: number | null;
  enableFileRetention?: boolean | null;
  retentionMaxAge?: number | null;
  retentionMaxAgeUnit?: string | null;
  retentionMinKeep?: number | null;
};

/**
 * Stored config → the retention subset the preview schema validates. Missing
 * mode/unit fall back to the count/days defaults the save path uses.
 */
export function retentionPolicyFromConfig(
  config: RetentionPolicyFromConfig
): RetentionPolicyInput {
  return {
    enableVersioning: Boolean(config.enableVersioning),
    versionsToKeep: config.versionsToKeep,
    versionRetentionMode: config.versionRetentionMode === 'gfs' ? 'gfs' : 'count',
    gfsKeepDaily: config.gfsKeepDaily,
    gfsKeepWeekly: config.gfsKeepWeekly,
    gfsKeepMonthly: config.gfsKeepMonthly,
    enableFileRetention: Boolean(config.enableFileRetention),
    retentionMaxAge: config.retentionMaxAge,
    retentionMaxAgeUnit:
      config.retentionMaxAgeUnit === 'months' ? 'months' : 'days',
    retentionMinKeep: config.retentionMinKeep,
  };
}

const empty = {
  supported: true,
  keepCount: 0,
  deleteCount: 0,
  items: [] as RetentionPreviewItem[],
  truncated: false,
} as const;

/**
 * Describe what the stored (or overridden) retention policy would delete at
 * the destination, using the same listing and the same pure selection as the
 * cleanup pass (`applyDestinationRetention`). Read-only: nothing is deleted,
 * no history is touched.
 */
export async function previewRetention(
  inputConfig: RetentionPreviewConfig,
  options: RetentionPreviewOptions = {}
): Promise<RetentionPreview> {
  const config: RetentionPreviewConfig = {
    ...inputConfig,
    destinationS3Profile:
      inputConfig.destinationS3Profile ??
      (inputConfig.destinationS3ProfileConfig
        ? {
            endpoint: inputConfig.destinationS3ProfileConfig.endpoint,
            bucket: inputConfig.destinationS3ProfileConfig.bucket,
          }
        : null),
  };
  const destinationKind = config.destinationKind || 'local';
  let timeZone = options.timeZone;
  if (!timeZone) {
    const { getAppTimezone } = await import('@/lib/settings/timezone');
    timeZone = await getAppTimezone();
  }
  const versionRetention = versionRetentionPolicyFromConfig(config);
  const pruneVersions = shouldPruneVersions(config);
  const fileRetention =
    !config.enableVersioning &&
    config.enableFileRetention &&
    config.retentionMaxAge &&
    config.retentionMinKeep
      ? {
          maxAge: config.retentionMaxAge,
          unit: (config.retentionMaxAgeUnit === 'months' ? 'months' : 'days') as RetentionAgeUnit,
          minKeep: config.retentionMinKeep,
        }
      : null;
  const mode: RetentionPreviewMode = pruneVersions
    ? versionRetention.mode
    : fileRetention
      ? 'files'
      : 'none';
  const warnings: string[] = [];

  const base: RetentionPreview = {
    ...empty,
    destinationKind,
    mode,
    timeZone,
    warnings,
    policy: {
      versionRetention: pruneVersions ? versionRetention : null,
      fileRetention,
    },
  };

  if (mode === 'none') {
    return {
      ...base,
      reason: config.enableVersioning
        ? 'Versioning is on but no keep count is configured, so nothing would be deleted.'
        : 'No retention policy would delete anything for this backup.',
    };
  }

  const finishVersions = async (
    candidates: ReadonlyArray<VersionDirCandidate>,
    /** The last version the friend holds, kept while newer ones only wait here. */
    lastDelivered: string | null = null,
    peerFolderTimes?: ReadonlyMap<string, number>
  ): Promise<RetentionPreview> => {
    // Same incomplete/running folders the cleanup pass sets apart.
    const states =
      destinationKind === 'peer' ? null : await loadVersionFolderStates(config);
    const foreign = states?.foreign ?? new Set<string>();
    const foreignOmitted = candidates
      .map((candidate) => (typeof candidate === 'string' ? candidate : candidate.name))
      .filter((name) => foreign.has(name))
      .sort()
      .reverse();
    if (foreignOmitted.length > 0) {
      warnings.push(
        `Skipped ${foreignOmitted.length} version folder(s) belonging to another backup on this destination: ${foreignOmitted.slice(0, 10).join(', ')}${foreignOmitted.length > 10 ? `, and ${foreignOmitted.length - 10} more` : ''}`
      );
    }
    const plan = planVersionRetention(candidates, versionRetention, {
      timeZone,
      leftoverNames: states?.leftovers.keys(),
      runningNames: states?.running,
      folderTimes: states?.folderTimes ?? peerFolderTimes,
      foreignNames: states?.foreign,
    });
    const waiting = lastDelivered != null && plan.delete.includes(lastDelivered);
    if (waiting) {
      plan.keep.push(lastDelivered);
      plan.delete = plan.delete.filter((name) => name !== lastDelivered);
      plan.items = plan.items.map((item) =>
        item.name === lastDelivered
          ? { ...item, keep: true, reasons: ['last version your friend has, until a newer one arrives'] }
          : item
      );
    }
    return {
      ...base,
      items: plan.items.slice(0, MAX_RETENTION_PREVIEW_ITEMS),
      keepCount: plan.keep.length,
      deleteCount: plan.delete.length,
      truncated: plan.items.length > MAX_RETENTION_PREVIEW_ITEMS,
    };
  };

  const finishFiles = async (
    files: FileCandidate[],
    options: { skipForeign?: boolean } = {}
  ): Promise<RetentionPreview> => {
    const foreign = options.skipForeign
      ? new Set<string>()
      : (await loadVersionFolderStates(config)).foreign;
    const ownFiles = files.filter((file) => !foreign.has(file.name));
    const omittedForeign = files
      .filter((file) => foreign.has(file.name))
      .map((file) => file.name)
      .sort();
    if (omittedForeign.length > 0) {
      warnings.push(
        `Skipped ${omittedForeign.length} file(s) belonging to another backup on this destination: ${omittedForeign.slice(0, 10).join(', ')}${omittedForeign.length > 10 ? `, and ${omittedForeign.length - 10} more` : ''}`
      );
    }
    let sourceError = '';
    const plan = await planFileRetentionWithSource(
      ownFiles,
      fileRetention!,
      destinationKind === 'peer'
        ? undefined
        : () =>
            listSourceFileNames(config).catch((error: unknown) => {
              // A run deletes nothing when it cannot read the source either.
              sourceError = error instanceof Error ? error.message : String(error);
              return new Set(ownFiles.map((file) => file.name));
            })
    );
    if (sourceError) warnings.push(`Nothing would be deleted: ${sourceError}`);
    const items = plan.items.map((item) => ({
      name: item.name,
      date: new Date(item.mtimeMs).toISOString(),
      keep: item.keep,
      reasons:
        sourceError && item.reasons.includes('still at the source')
          ? ['source could not be checked']
          : item.reasons,
    }));
    return {
      ...base,
      items: items.slice(0, MAX_RETENTION_PREVIEW_ITEMS),
      keepCount: items.filter((item) => item.keep).length,
      deleteCount: plan.delete.length,
      truncated: items.length > MAX_RETENTION_PREVIEW_ITEMS,
    };
  };

  const unsupported = (reason: string): RetentionPreview => ({
    ...base,
    supported: false,
    mode: null,
    reason,
  });

  if (destinationKind === 'local') {
    const directory = expandLocalPath(config.destinationPath);
    if (mode === 'files') {
      const listing = await listLocalArtifactFiles(config.destinationPath);
      if (!listing.exists) {
        warnings.push(`Destination directory does not exist yet: ${directory}`);
      }
      return finishFiles(listing.files);
    }
    const listing = await listLocalVersionDirs(directory);
    if (!listing.exists) {
      warnings.push(`Destination directory does not exist yet: ${directory}`);
    }
    return finishVersions(listing.names);
  }

  if (destinationKind === 'server') {
    if (!config.destinationServer) {
      return unsupported('Destination server is not configured for this backup.');
    }
    const { connectToServer } = await import('@/lib/ssh');
    const ssh = await connectToServer(config.destinationServer);
    try {
      if (mode === 'files') {
        const listing = await listRemoteArtifactFiles(ssh, config.destinationPath);
        if (!listing.ok) {
          warnings.push(
            `Could not list the destination directory${listing.error ? `: ${listing.error}` : ''}`
          );
          return await finishFiles([]);
        }
        if (listing.invalidLines > 0) {
          warnings.push(
            `Ignored ${listing.invalidLines} unparseable line(s) from the remote listing.`
          );
        }
        return await finishFiles(listing.files);
      }
      const baseDir = config.destinationPath.replace(/\/+$/, '') || '/';
      return await finishVersions(await listRemoteVersionDirNames(ssh, baseDir));
    } finally {
      ssh.dispose();
    }
  }

  if (destinationKind === 's3') {
    const profile = config.destinationS3ProfileConfig;
    if (!profile) {
      return unsupported('Destination S3 profile is not configured for this backup.');
    }
    const prefix = normalizeS3Prefix(config.destinationPath);
    if (mode === 'files') {
      const artifacts = await listS3TopLevelArtifacts(profile, prefix);
      return finishFiles(
        artifacts.map((artifact) => ({
          name: artifact.name,
          mtimeMs: artifact.lastModifiedMs,
        }))
      );
    }
    const versions = await listVersionPrefixes(profile, prefix);
    return finishVersions(
      versions.map((version) => ({ name: version.name, time: version.lastModifiedMs }))
    );
  }

  if (destinationKind === 'peer') {
    if (!config.destinationPeer) {
      return unsupported('Destination Bro Space peer is not configured for this backup.');
    }
    const { listPeerHistoryObjects } = await import('@/lib/peer/retention');
    const objects = await listPeerHistoryObjects(config.id, config.destinationPeer.id);
    const prefix = normalizeS3Prefix(config.destinationPath);
    if (mode === 'files') {
      return finishFiles(
        listPeerTopLevelArtifacts(objects, prefix).map((artifact) => ({
          name: artifact.name,
          mtimeMs: artifact.mtimeMs,
        })),
        { skipForeign: true }
      );
    }
    const versions = groupPeerVersionCandidates(objects, prefix);
    const folderTimes = new Map<string, number>();
    for (const version of versions) {
      if (version.writtenAtMs != null) folderTimes.set(version.name, version.writtenAtMs);
    }
    let lastDelivered: string | null = null;
    if (config.destinationPeer.transport !== 'direct') {
      const { newestDeliveredObjectKey } = await import('@/lib/peer/last-delivered');
      const key = await newestDeliveredObjectKey(config.id, config.destinationPeer.id);
      lastDelivered = versions.find((version) => key && version.keys.includes(key))?.name ?? null;
    }
    return finishVersions(
      versions.map((version) => ({ name: version.name, time: version.lastModifiedMs })),
      lastDelivered,
      folderTimes
    );
  }

  return unsupported(
    `Retention preview is not available for destination kind "${destinationKind}".`
  );
}
