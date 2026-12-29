import { listLocalEntryNames, listRemoteEntryNames } from './source-file-names';
import { DELETING_VERSION_PREFIX, parseVersionDirName } from './version-names';
import {
  entryNameUnderDestination,
  ownRunEntryNames,
  type DestinationRef,
} from './version-folders';
import { destinationRelativePath, type EndpointKind } from './destination';
import { listDestinationScopes, scopeToDestinationRef } from './destination-endpoints';

const CHUNK_STORE = '.lazybackup-chunks';
const DIGITS = '[0-9]';
const VERSION_GLOB =
  `${DIGITS.repeat(4)}-${DIGITS.repeat(2)}-${DIGITS.repeat(2)}_` +
  `${DIGITS.repeat(2)}-${DIGITS.repeat(2)}-${DIGITS.repeat(2)}`;

/** Anchored rsync rules for everything LazyBackup itself puts in a destination root. */
const GENERIC_RULES = [
  `P /${VERSION_GLOB}/`,
  `P /${VERSION_GLOB}-[0-9]*/`,
  `P /${CHUNK_STORE}/`,
  'P /*.chunks.json',
];

/** `.deleting-<version>` folders and `PARTIAL_ARCHIVE_RE` files, as rsync patterns. */
const UNFINISHED_ENTRY_PATTERNS = [
  `/${DELETING_VERSION_PREFIX}${VERSION_GLOB}*`,
  ...['tar', 'sql', 'sqlite'].flatMap((kind) =>
    ['', '.age'].map((suffix) => `/.*.${kind}.gz${suffix}.${'[0-9a-f]'.repeat(16)}.partial`)
  ),
];

function isLazyBackupEntry(name: string): boolean {
  return (
    name === CHUNK_STORE || name.endsWith('.chunks.json') || parseVersionDirName(name) !== null
  );
}

/**
 * Anchor an exact root-level name as an rsync pattern. rsync only treats a
 * backslash as an escape when the pattern also has a wildcard.
 */
export function anchoredRsyncName(name: string): string {
  const wildcard = RSYNC_WILDCARD.test(name);
  return `/${escapeRsyncSegment(name, wildcard)}`;
}

const RSYNC_WILDCARD = /[*?[]/;

function escapeRsyncSegment(segment: string, patternHasWildcard: boolean): string {
  return patternHasWildcard ? segment.replace(/[\\*?[]/g, '\\$&') : segment;
}

function usablePathSegments(relativePath: string): string[] | null {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => !usableName(segment))) return null;
  return segments;
}

/**
 * Protect another backup's destination nested below this one: every ancestor
 * directory is protected from deletion (`P /a/`), and the nested destination
 * itself plus all its contents are protected (`P /a/db/***`), even when the
 * source also has a folder with that path.
 */
export function nestedDestinationFilters(segments: readonly string[]): string[] {
  if (segments.length === 0) return [];
  const filters: string[] = [];
  for (let depth = 1; depth < segments.length; depth += 1) {
    const prefix = segments.slice(0, depth);
    // No trailing wildcard on ancestor rules: a backslash is literal unless a
    // wildcard character is present in the pattern itself.
    const hasWildcard = prefix.some((segment) => RSYNC_WILDCARD.test(segment));
    filters.push(
      `P /${prefix
        .map((segment) => escapeRsyncSegment(segment, hasWildcard))
        .join('/')}/`
    );
  }
  // `/***` is a wildcard, so every special character in every segment must be
  // escaped for the subtree rule.
  filters.push(
    `P /${segments.map((segment) => escapeRsyncSegment(segment, true)).join('/')}/***`
  );
  return filters;
}

function usableName(name: string): boolean {
  return !/[\r\n\0]/.test(name);
}

export type MirrorProtection = {
  /** rsync `--filter` rules, empty when there is nothing to protect. */
  filters: string[];
  /** Run log line naming what was kept. */
  log: string;
};

/**
 * `--delete` in a destination that still holds older backups of this config
 * (versioning, dedup or encryption was on before) would remove all of them.
 * Decide what rsync must not delete.
 *
 * When the source itself holds such entries it is a backup folder being
 * mirrored, and expired versions must disappear from the mirror too: then only
 * entries known to be runs of this config are protected.
 */
export function planMirrorProtection(options: {
  destinationNames: readonly string[];
  ownNames: ReadonlySet<string>;
  sourceHasBackupEntries: boolean;
  /** Relative paths (from this destination root) of other configs' destinations inside it. */
  nestedPaths?: readonly string[];
}): MirrorProtection {
  const present = options.destinationNames.filter(usableName);
  const own = present.filter((name) => options.ownNames.has(name));
  const generic = options.sourceHasBackupEntries ? [] : present.filter(isLazyBackupEntry);
  const kept = [...new Set([...own, ...generic])].sort();
  const nested = [...new Set(options.nestedPaths ?? [])]
    .map((path) => ({ path, segments: usablePathSegments(path) }))
    .filter((entry): entry is { path: string; segments: string[] } => entry.segments !== null)
    .sort((a, b) => a.path.localeCompare(b.path));
  const nestedFilters = [
    ...new Set(nested.flatMap((entry) => nestedDestinationFilters(entry.segments))),
  ];
  if (kept.length === 0 && nestedFilters.length === 0) return { filters: [], log: '' };
  const exact = own.filter((name) => generic.length === 0 || !isLazyBackupEntry(name));
  const parts: string[] = [];
  if (kept.length > 0) {
    const shown = kept.slice(0, 10).join(', ');
    const more = kept.length > 10 ? `, and ${kept.length - 10} more` : '';
    parts.push(`kept ${kept.length} older backup item(s) at the destination: ${shown}${more}`);
  }
  if (nested.length > 0) {
    const shownNested = nested.slice(0, 10).map((entry) => `/${entry.path}`).join(', ');
    const moreNested = nested.length > 10 ? `, and ${nested.length - 10} more` : '';
    parts.push(
      `kept ${nested.length} other backup destination(s) inside it: ${shownNested}${moreNested}`
    );
  }
  return {
    filters: [
      ...nestedFilters,
      ...(generic.length > 0 ? GENERIC_RULES : []),
      ...exact.map((name) => `P ${anchoredRsyncName(name)}`),
    ],
    log: `Mirror deletes: ${parts.join('; ')}.${kept.length > 0 ? ' Delete them by hand when you no longer need them.' : ''}`,
  };
}

type Shell = Parameters<typeof listRemoteEntryNames>[0];
type Location = { path: string; connect?: () => Promise<Shell> };

async function listNames(location: Location): Promise<string[]> {
  return location.connect
    ? listRemoteEntryNames(await location.connect(), location.path)
    : listLocalEntryNames(location.path);
}

export async function resolveMirrorProtection(options: {
  config: DestinationRef & { id: string; destinationPath: string };
  historyId: string;
  destination: Location;
  source: Location;
}): Promise<MirrorProtection> {
  // Not being able to look is no reason to delete: the run fails instead.
  const destinationNames = await listNames(options.destination);
  if (destinationNames.length === 0) return { filters: [], log: '' };
  const scopes = await listDestinationScopes();
  const ownScope = scopes.find((scope) => scope.id === options.config.id);
  const ownRef: DestinationRef & { id: string; destinationPath: string } = {
    ...options.config,
    destinationServer:
      options.config.destinationServer ?? ownScope?.destinationServer ?? null,
    destinationS3Profile:
      options.config.destinationS3Profile ?? ownScope?.destinationS3Profile ?? null,
  };
  const ownNames = await ownRunEntryNames(ownRef, { exceptHistoryId: options.historyId });
  const nestedPaths: string[] = [];
  for (const scope of scopes) {
    if (scope.id === options.config.id) continue;
    const relative = destinationRelativePath(
      {
        ...ownRef,
        destinationKind: (ownRef.destinationKind || 'local') as EndpointKind,
        destinationPath: options.config.destinationPath,
      },
      scope
    );
    if (relative === null) continue;
    if (relative === '') {
      // Two backups already share this destination root: keep the other's
      // own entries (version folders, archives, dedup store) too.
      const otherNames = await ownRunEntryNames(scopeToDestinationRef(scope));
      for (const name of otherNames) ownNames.add(name);
    } else {
      nestedPaths.push(relative);
    }
  }
  const needsSourceCheck = destinationNames.some(isLazyBackupEntry);
  const sourceHasBackupEntries = needsSourceCheck
    ? await listNames(options.source)
        .then((names) => names.some(isLazyBackupEntry))
        .catch(() => false)
    : false;
  return planMirrorProtection({
    destinationNames,
    ownNames,
    sourceHasBackupEntries,
    nestedPaths,
  });
}

/**
 * Anchored exclude patterns for the older runs that share a non-versioned
 * run's folder, so restoring or copying that run does not carry them along.
 * Half-deleted versions and interrupted archive uploads have no name on a
 * history row, so they are matched by the exact shape LazyBackup gives them.
 */
export async function otherRunExcludes(options: {
  config: DestinationRef & { id: string; destinationPath: string };
  historyId: string;
  artifactPath: string;
}): Promise<{ patterns: string[]; count: number }> {
  // A versioned run's folder is itself below the destination: nothing to skip.
  if (entryNameUnderDestination(options.artifactPath, options.config)) {
    return { patterns: [], count: 0 };
  }
  const names = await ownRunEntryNames(options.config, { exceptHistoryId: options.historyId });
  const patterns = [...names].filter(usableName).sort().map(anchoredRsyncName);
  return { patterns: [...patterns, ...UNFINISHED_ENTRY_PATTERNS], count: patterns.length };
}
