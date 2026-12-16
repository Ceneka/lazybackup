/**
 * Deduplicated storage derives its chunk-store base from the manifest path on
 * restore, so server/S3 destination paths must be normalized (no empty, `.` or
 * `..` segments). A leading `/`, a leading `~/` and trailing slashes are fine.
 */
export const DEDUP_NON_NORMALIZED_DESTINATION_PATH_MESSAGE =
  'Deduplicated storage requires a normalized destination path for server/S3/peer destinations (no empty, "." or ".." segments)';

export function isNormalizedDedupDestinationPath(destinationPath: string): boolean {
  if (typeof destinationPath !== 'string' || !destinationPath) return false;
  if (/[\0\r\n]/.test(destinationPath)) return false;
  let rest = destinationPath;
  if (rest.startsWith('~/')) {
    rest = rest.slice(2);
  } else if (rest.startsWith('/')) {
    rest = rest.slice(1);
  }
  rest = rest.replace(/\/+$/, '');
  if (rest === '') return true;
  const segments = rest.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
  }
  return true;
}

export function dedupDestinationPathIssue(
  destinationKind: string | null | undefined,
  destinationPath: string
): string | null {
  if (
    destinationKind !== 'server' &&
    destinationKind !== 's3' &&
    destinationKind !== 'peer'
  ) {
    return null;
  }
  return isNormalizedDedupDestinationPath(destinationPath)
    ? null
    : DEDUP_NON_NORMALIZED_DESTINATION_PATH_MESSAGE;
}
