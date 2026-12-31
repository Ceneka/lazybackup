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

/**
 * Only path restores offer the two-way choice. Database/volume restores keep
 * their original target by default (and always require the overwrite
 * confirmation); Git restores always need a typed directory.
 */
export function restoreSupportsTargetModes(
  sourceType: RestoreSourceTypeLike
): boolean {
  return (sourceType ?? 'path') === 'path';
}

/** Path restores default to a scratch copy; every other type keeps its target. */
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
  return suggestedRestoreTargetPath(original, input.now);
}

/**
 * Whether the overwrite confirmation must be ticked.
 *
 * Database/volume/Git restores always overwrite something. A path restore
 * needs it when restoring in place, or when a "new location" was edited back
 * to the original path (no retarget flag then, so this is the only guard).
 */
export function restoreNeedsOverwriteConfirm(input: {
  sourceType: RestoreSourceTypeLike;
  mode: RestoreTargetMode;
  targetName: string | null | undefined;
  originalTarget: string | null | undefined;
}): boolean {
  const sourceType = input.sourceType ?? 'path';
  if (sourceType !== 'path') return true;
  if (input.mode === 'in-place') return true;
  const target = (input.targetName ?? '').trim();
  const original = (input.originalTarget ?? '').trim();
  return Boolean(target && original && target === original);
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
export function restoreModeLabel(mode: RestoreTargetMode): string {
  return mode === 'new-location' ? RESTORE_NEW_LOCATION_LABEL : RESTORE_IN_PLACE_LABEL;
}

export function restoreModeDescription(mode: RestoreTargetMode): string {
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
