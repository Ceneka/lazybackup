/**
 * Which optional source fields apply to a backup. Shared by the update merge
 * (clear leftovers after a source switch) and the detail page (hide leftovers
 * stored by older versions).
 */
export type BackupSourceIdentity = {
  sourceKind?: string | null;
  sourceType?: string | null;
  copyOfConfigId?: string | null;
};

export function sourceSupportsCommands(source: BackupSourceIdentity): boolean {
  if (source.copyOfConfigId) return false;
  return (
    source.sourceKind !== 's3' &&
    source.sourceKind !== 'git' &&
    source.sourceType !== 'lazybackup_instance'
  );
}

export function sourceSupportsExcludePatterns(source: BackupSourceIdentity): boolean {
  if (source.copyOfConfigId) return false;
  return (
    source.sourceType !== 'database' &&
    source.sourceType !== 'lazybackup_instance' &&
    source.sourceType !== 'git_repo'
  );
}

export function sourceSupportsAllowEmptySource(source: BackupSourceIdentity): boolean {
  if (source.copyOfConfigId) return true;
  return (
    source.sourceType === 'path' ||
    source.sourceType === 'docker_volume' ||
    source.sourceType === 'database'
  );
}

export type SourceOptionalFieldKey =
  | 'preBackupCommands'
  | 'postBackupCommands'
  | 'onFailureCommands'
  | 'excludePatterns'
  | 'allowEmptySource';

/** Table used when a source switch can leave stale optional fields behind. */
export const SOURCE_OPTIONAL_FIELDS: ReadonlyArray<{
  key: SourceOptionalFieldKey;
  applies: (source: BackupSourceIdentity) => boolean;
}> = [
  { key: 'preBackupCommands', applies: sourceSupportsCommands },
  { key: 'postBackupCommands', applies: sourceSupportsCommands },
  { key: 'onFailureCommands', applies: sourceSupportsCommands },
  { key: 'excludePatterns', applies: sourceSupportsExcludePatterns },
  { key: 'allowEmptySource', applies: sourceSupportsAllowEmptySource },
];
