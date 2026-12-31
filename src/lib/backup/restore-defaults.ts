/**
 * Restore-dialog defaults.
 *
 * The dialog used to pre-fill the original source path, so overwriting
 * production was one click. Path restores now default to a fresh
 * `<sourcePath>-restore-<timestamp>` copy on the same host; restoring in place
 * is an explicit choice behind a confirmation that names the target.
 *
 * Pure helpers so the choice/labels stay testable without rendering the dialog.
 */

import { format } from 'date-fns';
import { CONTAINER_RESTORE_TARGET_WARNING } from './container-env-text';

export type RestoreTargetMode = 'new-location' | 'in-place';

export type RestoreSourceTypeLike = string | null | undefined;

export const RESTORE_NEW_LOCATION_LABEL = 'Restore to a new location';
export const RESTORE_IN_PLACE_LABEL = 'Restore in place (overwrite the original)';
export const RESTORE_NEW_DATABASE_LABEL = 'Restore into a new database';
export const RESTORE_ORIGINAL_DATABASE_LABEL =
  'Restore into the original database (overwrite it)';

/**
 * Path and database restores offer the two-way choice. Database restores
 * default to a new `<name>_restore_<yyyymmdd>` database; volume/Git restores
 * keep their target (and always require the overwrite confirmation).
 */
export function restoreSupportsTargetModes(
  sourceType: RestoreSourceTypeLike
): boolean {
  const type = sourceType ?? 'path';
  return type === 'path' || type === 'database';
}

/** Path and database restores default to a scratch target; others keep theirs. */
export function defaultRestoreTargetMode(
  sourceType: RestoreSourceTypeLike
): RestoreTargetMode {
  return restoreSupportsTargetModes(sourceType) ? 'new-location' : 'in-place';
}

/**
 * Suggested new-location target: `<sourcePath>-restore-<YYYYMMDD-HHmm>` on the
 * same host, named in the browser's local time.
 */
export function suggestedRestoreTargetPath(
  sourcePath: string,
  now: Date
): string {
  const trimmed = (sourcePath || '').trim().replace(/\/+$/, '');
  const stamp = format(now, 'yyyyMMdd-HHmm');
  if (!trimmed) return `/restore-${stamp}`;
  return `${trimmed}-restore-${stamp}`;
}

/** PostgreSQL truncates identifiers at 63 bytes; keep MySQL's 64 valid too. */
export const MAX_RESTORE_DATABASE_NAME_LENGTH = 63;

/** Suggested new-database target: `<name>_restore_<YYYYMMDD>`, within the engine limit. */
export function suggestedRestoreDatabaseName(
  name: string,
  now: Date
): string {
  const trimmed = (name || '').trim();
  const stamp = format(now, 'yyyyMMdd');
  if (!trimmed) return `restore_${stamp}`;
  const suffix = `_restore_${stamp}`;
  const maxBase = Math.max(1, MAX_RESTORE_DATABASE_NAME_LENGTH - suffix.length);
  return `${trimmed.slice(0, maxBase)}${suffix}`;
}

/** Initial value of the target field for the selected mode. */
export function initialRestoreTarget(input: {
  sourceType: RestoreSourceTypeLike;
  mode: RestoreTargetMode;
  /** The run's original target (path/database/volume); null when unknown. */
  originalTarget: string | null | undefined;
  now: Date;
}): string {
  const sourceType = input.sourceType ?? 'path';
  // A Git mirror has no filesystem target of its own: the user must pick one.
  if (sourceType === 'git_repo') return '';
  const original = (input.originalTarget ?? '').trim();
  if (input.mode === 'in-place' || !original) return original;
  if (sourceType === 'database') {
    return suggestedRestoreDatabaseName(original, input.now);
  }
  return suggestedRestoreTargetPath(original, input.now);
}

/**
 * Whether the overwrite confirmation must be ticked.
 *
 * Volume and Git restores always overwrite something. A path or database
 * restore needs it in place, or when the target was edited back to the
 * original name/path (no retarget flag then, so this is the only guard).
 */
export function restoreNeedsOverwriteConfirm(input: {
  sourceType: RestoreSourceTypeLike;
  mode: RestoreTargetMode;
  targetName: string | null | undefined;
  originalTarget: string | null | undefined;
}): boolean {
  const sourceType = input.sourceType ?? 'path';
  if (sourceType === 'docker_volume' || sourceType === 'git_repo') return true;
  if (input.mode === 'in-place') return true;
  const target = (input.targetName ?? '').trim();
  const original = (input.originalTarget ?? '').trim();
  return Boolean(target && original && target === original);
}

/**
 * Whether the retarget confirmation checkbox is needed. Generated new
 * locations/names on the same host are the safe default (no scary checkbox);
 * in-place restores, user-typed targets and another host keep it.
 */
export function restoreNeedsRetargetConfirm(input: {
  sourceType: RestoreSourceTypeLike;
  hostChanged: boolean;
  connectionChanged?: boolean;
  nameChanged: boolean;
  mode: RestoreTargetMode;
  targetName: string | null | undefined;
  suggestedTarget: string | null | undefined;
}): boolean {
  if (input.hostChanged || input.connectionChanged) return true;
  if (!input.nameChanged) return false;
  const sourceType = input.sourceType ?? 'path';
  const target = (input.targetName ?? '').trim();
  const suggested = (input.suggestedTarget ?? '').trim();
  const generatedNew =
    input.mode === 'new-location' &&
    (sourceType === 'path' || sourceType === 'database') &&
    Boolean(suggested) &&
    target === suggested;
  return !generatedNew;
}

/** Confirmation copy that names the exact target being overwritten. */
export function restoreOverwriteConfirmLabel(input: {
  sourceType: RestoreSourceTypeLike;
  targetName: string | null | undefined;
}): string {
  const sourceType = input.sourceType ?? 'path';
  const target = (input.targetName ?? '').trim();
  if (!target) {
    if (sourceType === 'database') {
      return 'I understand this loads the dump into the target database.';
    }
    if (sourceType === 'docker_volume') {
      return 'I understand this overwrites the files in the target volume.';
    }
    if (sourceType === 'git_repo') {
      return 'I understand this unpacks the mirror into the target directory.';
    }
    return 'I understand this overwrites the original source path.';
  }
  if (sourceType === 'database') {
    return `I understand this loads the dump into database “${target}”, overwriting existing objects.`;
  }
  if (sourceType === 'docker_volume') {
    return `I understand this overwrites the files in volume “${target}”.`;
  }
  if (sourceType === 'git_repo') {
    return `I understand this unpacks the mirror into “${target}”.`;
  }
  return `I understand this overwrites “${target}”, the backup’s original source.`;
}

/** Radio label for a mode (kept here so the copy is consistent and testable). */
export function restoreModeLabel(
  mode: RestoreTargetMode,
  sourceType?: RestoreSourceTypeLike
): string {
  if (sourceType === 'database') {
    return mode === 'new-location'
      ? RESTORE_NEW_DATABASE_LABEL
      : RESTORE_ORIGINAL_DATABASE_LABEL;
  }
  return mode === 'new-location' ? RESTORE_NEW_LOCATION_LABEL : RESTORE_IN_PLACE_LABEL;
}

export function restoreModeDescription(
  mode: RestoreTargetMode,
  sourceType?: RestoreSourceTypeLike
): string {
  if (sourceType === 'database') {
    return mode === 'new-location'
      ? 'Creates a new database; the original stays untouched.'
      : 'Writes over the original database; only use this when you mean to replace it.';
  }
  return mode === 'new-location'
    ? 'Leaves the original untouched — restores into a fresh copy next to it.'
    : 'Writes over the original location; only use this when you mean to replace it.';
}

/**
 * Warning for a local restore target that is not on a mounted volume inside a
 * container: the files would live in the container layer and vanish when the
 * container is recreated. Non-blocking; null when there is nothing to warn.
 */
export function restoreTargetContainerWarning(input: {
  inContainer: boolean;
  targetPath: string;
  targetOnMountedVolume: boolean | null | undefined;
}): string | null {
  if (!input.inContainer || !input.targetPath.trim()) return null;
  if (input.targetOnMountedVolume !== false) return null;
  return CONTAINER_RESTORE_TARGET_WARNING;
}
