import { listLocalEntryNames, listRemoteEntryNames } from './source-file-names';
import { DELETING_VERSION_PREFIX, parseVersionDirName } from './version-names';
import {
  entryNameUnderDestination,
  ownRunEntryNames,
  type DestinationRef,
} from './version-folders';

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
  return `/${/[*?[]/.test(name) ? name.replace(/[\\*?[]/g, '\\$&') : name}`;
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
}): MirrorProtection {
  const present = options.destinationNames.filter(usableName);
  const own = present.filter((name) => options.ownNames.has(name));
  const generic = options.sourceHasBackupEntries ? [] : present.filter(isLazyBackupEntry);
  const kept = [...new Set([...own, ...generic])].sort();
  if (kept.length === 0) return { filters: [], log: '' };
  const exact = own.filter((name) => generic.length === 0 || !isLazyBackupEntry(name));
  const shown = kept.slice(0, 10).join(', ');
  const more = kept.length > 10 ? `, and ${kept.length - 10} more` : '';
  return {
    filters: [
      ...(generic.length > 0 ? GENERIC_RULES : []),
      ...exact.map((name) => `P ${anchoredRsyncName(name)}`),
    ],
    log: `Mirror deletes: kept ${kept.length} older backup item(s) at the destination: ${shown}${more}. Delete them by hand when you no longer need them.`,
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
  const ownNames = await ownRunEntryNames(options.config, { exceptHistoryId: options.historyId });
  const needsSourceCheck = destinationNames.some(isLazyBackupEntry);
  const sourceHasBackupEntries = needsSourceCheck
    ? await listNames(options.source)
        .then((names) => names.some(isLazyBackupEntry))
        .catch(() => false)
    : false;
  return planMirrorProtection({ destinationNames, ownNames, sourceHasBackupEntries });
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
