/**
 * Per-backup `preserveMetadata`: rsync preserves hard links, ACLs, xattrs,
 * sparse files and numeric ids on plain path trees. Archives (encrypted or
 * deduplicated `.tar.gz`), non-filesystem endpoints and linked copies (which
 * inherit the parent's setting via the run snapshot) cannot use it.
 */
export const PRESERVE_METADATA_RSYNC_FLAGS = [
  '-H',
  '-A',
  '-X',
  '-S',
  '--numeric-ids',
] as const;

export type PreserveMetadataConfigLike = {
  sourceType?: string | null;
  sourceKind?: string | null;
  destinationKind?: string | null;
  enableDedup?: boolean | null;
  enableEncryption?: boolean | null;
};

/** Why `preserveMetadata` cannot be enabled for this combination, or null. */
export function preserveMetadataCombinationIssue(
  config: PreserveMetadataConfigLike
): string | null {
  if (config.sourceType !== 'path') {
    return 'preserveMetadata is only supported for path backups';
  }
  if (config.sourceKind !== 'local' && config.sourceKind !== 'server') {
    return 'preserveMetadata requires a local or SSH server source';
  }
  if (config.destinationKind !== 'local' && config.destinationKind !== 'server') {
    return 'preserveMetadata requires a local or SSH server destination (S3 and Bro Space are not supported)';
  }
  if (config.enableDedup) {
    return 'preserveMetadata cannot be combined with deduplicated storage (the .tar.gz archive does not preserve ACLs, xattrs or hard links)';
  }
  if (config.enableEncryption) {
    return 'preserveMetadata cannot be combined with encryption (the .tar.gz.age archive does not preserve ACLs, xattrs or hard links)';
  }
  return null;
}

export const PRESERVE_METADATA_COPY_ISSUE =
  'Linked copies inherit metadata preservation from the parent backup; preserveMetadata is not configurable on a copy';
