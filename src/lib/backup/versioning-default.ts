/**
 * Default for `enableVersioning` on a new backup when the caller does not choose.
 *
 * Versioning stays on unless the caller asked for something that contradicts
 * it: an exact mirror (`deleteExtraneous`) or age-based file retention. Bro
 * peers always keep versions, because the form has always forced it on.
 */
export function defaultEnableVersioning(config: {
  destinationKind: string;
  enableFileRetention?: boolean;
  deleteExtraneous?: boolean;
}): boolean {
  if (config.destinationKind === 'peer') return true;
  if (config.enableFileRetention) return false;
  if (config.deleteExtraneous) return false;
  return true;
}

export const VERSIONING_OFF_WARNING =
  'Each run replaces the last one. You will have only one restore point.';

export type VersioningCost = 'hard-linked' | 'dedup' | 'full-copy';

/** What an extra version costs for this backup (see `versioningCostHint`). */
export function versioningCost(config: {
  sourceType: string;
  sourceKind: string;
  destinationKind: string;
  enableDedup: boolean;
  enableEncryption: boolean;
}): VersioningCost {
  if (config.enableDedup && config.sourceType !== 'lazybackup_instance') {
    return 'dedup';
  }
  if (
    config.sourceType === 'path' &&
    (config.sourceKind === 'local' || config.sourceKind === 'server') &&
    (config.destinationKind === 'local' || config.destinationKind === 'server') &&
    !config.enableEncryption
  ) {
    return 'hard-linked';
  }
  return 'full-copy';
}

export function versioningCostHint(config: {
  sourceType: string;
  sourceKind: string;
  destinationKind: string;
  enableDedup: boolean;
  enableEncryption: boolean;
}): string {
  switch (versioningCost(config)) {
    case 'hard-linked':
      return 'Unchanged files are hard-linked, so versions are cheap (full copies if the disk has no hard links, e.g. SMB or exFAT).';
    case 'dedup':
      return 'Only changes are stored, so old versions cost little extra space.';
    case 'full-copy':
      return 'Each version is a full copy, so every version uses as much space as the last one.';
  }
}
