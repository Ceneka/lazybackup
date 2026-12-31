import { parseRestoreSnapshot } from './restore-snapshot';

export type RestoreEligibilityInput = {
  status?: string | null;
  sourceType?: string | null;
  destinationKind?: string | null;
  artifactPath?: string | null;
  artifactRemoved?: boolean | null;
  /** Why the artifact is gone (retention, superseded by a newer run, …). */
  artifactRemovedReason?: string | null;
  /** SSH dest: must be `key` to pull. Password-only dests cannot restore/download. */
  destinationAuthType?: string | null;
};

function isRestorableSourceType(sourceType: string | null | undefined): boolean {
  const t = sourceType || 'path';
  return t === 'docker_volume' || t === 'database' || t === 'path' || t === 'git_repo';
}

function isRestorableDestination(input: RestoreEligibilityInput): boolean {
  const kind = input.destinationKind || 'local';
  if (kind === 'local' || kind === 's3' || kind === 'peer') return true;
  if (kind === 'server') return input.destinationAuthType === 'key';
  return false;
}

/** Build eligibility from a history row + nested backupConfig (list/detail/download). */
export function restoreEligibilityFromHistory(entry: {
  status?: string | null;
  artifactPath?: string | null;
  artifactRemoved?: boolean | null;
  artifactRemovedReason?: string | null;
  /** JSON restore snapshot; prefer its endpoints over a since-edited live config. */
  configSnapshot?: string | null;
  backupConfig?: {
    sourceType?: string | null;
    destinationKind?: string | null;
    destinationServer?: { authType?: string | null } | null;
  } | null;
}): RestoreEligibilityInput {
  const snapshot = parseRestoreSnapshot(entry.configSnapshot);
  return {
    status: entry.status,
    sourceType: snapshot?.sourceType ?? entry.backupConfig?.sourceType,
    destinationKind: snapshot?.destinationKind ?? entry.backupConfig?.destinationKind,
    artifactPath: entry.artifactPath,
    artifactRemoved: entry.artifactRemoved,
    ...(entry.artifactRemovedReason !== undefined
      ? { artifactRemovedReason: entry.artifactRemovedReason }
      : {}),
    destinationAuthType: entry.backupConfig?.destinationServer?.authType,
  };
}

/**
 * Whether History UI should offer restore (path tree, Docker volume, database dump, or Git mirror).
 * Local dest (on disk), S3, bro peer, or SSH dest with key auth (pull then restore).
 */
export function canRestoreDockerVolumeBackup(
  input: RestoreEligibilityInput
): boolean {
  return (
    input.status === 'success' &&
    isRestorableSourceType(input.sourceType) &&
    isRestorableDestination(input) &&
    Boolean(input.artifactPath) &&
    !input.artifactRemoved
  );
}

/** Alias — restore applies to path trees, volume archives, and database dumps. */
export const canRestoreBackup = canRestoreDockerVolumeBackup;

/**
 * Instance archives are not restorable through the pipeline (manual restore is
 * documented), but downloading the passphrase-wrapped archive is exactly the
 * disaster-recovery path. Download therefore has its own source-type gate.
 */
function isDownloadableSourceType(sourceType: string | null | undefined): boolean {
  const t = sourceType || 'path';
  return isRestorableSourceType(t) || t === 'lazybackup_instance';
}

/**
 * Download gate: successful artifact on local / S3 / peer / key-auth SSH dest.
 * Broader than restore only for LazyBackup instance archives.
 */
export function canDownloadBackup(input: RestoreEligibilityInput): boolean {
  return (
    input.status === 'success' &&
    isDownloadableSourceType(input.sourceType) &&
    isRestorableDestination(input) &&
    Boolean(input.artifactPath) &&
    !input.artifactRemoved
  );
}

/** Basename for Content-Disposition from a local, s3://, or peer:// artifact path. */
export function downloadFilenameFromArtifactPath(artifactPath: string): string {
  const trimmed = artifactPath.replace(/[/\\]+$/, '');
  const last = trimmed.split(/[/\\]/).filter(Boolean).pop() || 'backup';
  return sanitizeDownloadFilename(last);
}

export function sanitizeDownloadFilename(name: string): string {
  const cleaned = name.replace(/[\r\n"]/g, '').replace(/[/\\]/g, '_').trim();
  return (cleaned || 'backup').slice(0, 200);
}

/** Add .tar.gz when packing a directory tree for download. */
export function downloadFilenameForLocalPath(
  localPath: string,
  isDirectory: boolean
): string {
  const base = downloadFilenameFromArtifactPath(localPath);
  if (
    isDirectory &&
    !base.toLowerCase().endsWith('.tar.gz') &&
    !base.toLowerCase().endsWith('.tgz')
  ) {
    return `${base}.tar.gz`;
  }
  return base;
}

export function contentDispositionAttachment(filename: string): string {
  return `attachment; filename="${sanitizeDownloadFilename(filename)}"`;
}

export const SSH_DEST_RESTORE_NEEDS_KEY =
  'Restore from this SSH destination needs key authentication on the dest server (password-only cannot pull the artifact).';

export const SSH_DEST_DOWNLOAD_NEEDS_KEY =
  'Download from this SSH destination needs key authentication on the dest server (password-only cannot pull the artifact).';

function sourceKindLabel(sourceType: string): string {
  return sourceType === 'database'
    ? 'database'
    : sourceType === 'docker_volume'
      ? 'volume'
      : sourceType === 'git_repo'
        ? 'git mirror'
        : sourceType === 'lazybackup_instance'
          ? 'instance'
          : 'path';
}

/** Explain why download is unavailable, mirroring {@link restoreBlockedReason}. */
export function downloadBlockedReason(
  input: RestoreEligibilityInput
): string | null {
  const sourceType = input.sourceType || 'path';
  if (!isDownloadableSourceType(sourceType)) {
    return null;
  }
  if (input.status !== 'success') {
    return `Only successful ${sourceKindLabel(sourceType)} backups can be downloaded.`;
  }
  if (!isRestorableDestination(input)) {
    if ((input.destinationKind || 'local') === 'server') {
      if (input.destinationAuthType === 'password') {
        return SSH_DEST_DOWNLOAD_NEEDS_KEY;
      }
      return 'Download needs the destination server to pull the artifact.';
    }
    return 'Download needs the artifact on this host, in S3, on a paired bro, or on an SSH destination with key auth.';
  }
  if (!input.artifactPath) {
    return 'This run has no stored artifact path.';
  }
  if (input.artifactRemoved) {
    const reason = input.artifactRemovedReason?.trim();
    return reason ? `This backup is no longer available: ${reason}` : 'artifact removed by retention';
  }
  return null;
}

/** Explain why restore is unavailable when it is a restorable source type but still blocked. */
export function restoreBlockedReason(
  input: RestoreEligibilityInput
): string | null {
  const sourceType = input.sourceType || 'path';
  if (!isRestorableSourceType(sourceType)) {
    return null;
  }
  const kindLabel = sourceKindLabel(sourceType);
  if (input.status !== 'success') {
    return `Only successful ${kindLabel} backups can be restored.`;
  }
  if (!isRestorableDestination(input)) {
    if ((input.destinationKind || 'local') === 'server') {
      if (input.destinationAuthType === 'password') {
        return SSH_DEST_RESTORE_NEEDS_KEY;
      }
      return 'Restore needs the destination server to pull the artifact.';
    }
    return 'Restore needs the artifact on this host, in S3, on a paired bro, or on an SSH destination with key auth.';
  }
  if (!input.artifactPath) {
    return 'This run has no stored artifact path.';
  }
  if (input.artifactRemoved) {
    const reason = input.artifactRemovedReason?.trim();
    return reason ? `This backup is no longer available: ${reason}` : 'artifact removed by retention';
  }
  return null;
}

export const INSTANCE_RESTORE_BY_HAND_NOTE =
  'Instance backups are restored by hand: download the archive and follow the restore steps.';

export type HistoryActionAvailability = {
  canRestore: boolean;
  canDownload: boolean;
  canBrowseFiles: boolean;
  /** Layout: the View backup link spans the row when no other action exists. */
  viewBackupFullWidth: boolean;
  /** Explanation shown under the actions (why restore/download is missing). */
  note: string | null;
};

/** What the History detail action panel should show for one run. */
export function historyActionAvailability(
  input: RestoreEligibilityInput
): HistoryActionAvailability {
  const canRestore = canRestoreBackup(input);
  const canDownload = canDownloadBackup(input);
  const sourceType = input.sourceType || 'path';
  const canBrowseFiles =
    canRestore && (sourceType === 'path' || sourceType === 'docker_volume');
  let note: string | null = null;
  if (sourceType === 'lazybackup_instance') {
    note = canDownload
      ? INSTANCE_RESTORE_BY_HAND_NOTE
      : downloadBlockedReason(input);
  } else if (!canRestore) {
    note = restoreBlockedReason(input);
  }
  return {
    canRestore,
    canDownload,
    canBrowseFiles,
    viewBackupFullWidth: !canRestore && !canDownload,
    note,
  };
}
