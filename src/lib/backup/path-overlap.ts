/**
 * Source and destination on the same machine (path backups).
 *
 * - Destination equal to the source: refused, there would be no second copy.
 * - Destination inside the source: allowed, but the destination is excluded
 *   from the copy; otherwise every run copies all earlier backups again.
 * - Source inside a mirrored destination with deletes on: refused, the run
 *   would delete the source.
 */
import { realpathSync } from 'fs';
import path from 'path';
import { expandLocalPath } from '@/lib/backup/local-paths';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';

type EndpointServer = { id: string; host: string; port: number } | null | undefined;

export type PathOverlapConfig = {
  sourceKind?: string | null;
  sourceType?: string | null;
  sourcePath: string;
  destinationKind?: string | null;
  destinationPath: string;
  server?: EndpointServer;
  destinationServer?: EndpointServer;
  enableVersioning?: boolean | null;
};

export type PathOverlap = {
  /** Reason to refuse the run, or null. */
  problem: string | null;
  /** Destination relative to the source, when it is inside it. */
  inside: string | null;
  /** Anchored rsync pattern that leaves {@link inside} out, or null. */
  exclude: string | null;
};

const NONE: PathOverlap = { problem: null, inside: null, exclude: null };

function normalizePath(value: string): string {
  return path.posix.normalize(value).replace(/(.)\/+$/, '$1');
}

/** `child` relative to `parent`, or null when it is not below it. */
function below(parent: string, child: string): string | null {
  const base = parent === '/' ? '/' : `${parent}/`;
  return child !== parent && child.startsWith(base) ? child.slice(base.length) : null;
}

/** Literal path → anchored rsync pattern. A backslash only escapes when a wildcard is present. */
export function anchoredExclude(relative: string): string {
  return `/${/[*?[]/.test(relative) ? relative.replace(/[\\*?[\]]/g, '\\$&') : relative}`;
}

/** Same relation rules on two canonical paths. */
export function comparePaths(options: {
  source: string;
  destination: string;
  sourceIsFile?: boolean;
  versioned: boolean;
  deleteExtraneous: boolean;
}): PathOverlap {
  const source = normalizePath(options.source);
  const destination = normalizePath(options.destination);
  if (options.sourceIsFile) {
    return !options.versioned && path.posix.dirname(source) === destination
      ? {
          problem: `The destination ${destination} is the folder that holds the source file ${source}, so the backup would be the file itself. Choose another destination folder.`,
          inside: null,
          exclude: null,
        }
      : NONE;
  }
  if (source === destination) {
    return {
      problem: `The destination is the same folder as the source (${source}), so there would be no second copy. Choose another destination folder.`,
      inside: null,
      exclude: null,
    };
  }
  const inside = below(source, destination);
  if (inside) return { problem: null, inside, exclude: anchoredExclude(inside) };
  if (options.deleteExtraneous && !options.versioned && below(destination, source)) {
    return {
      problem: `The source ${source} is inside the destination ${destination}, and "Delete files removed at the source" would delete it. Choose another destination folder or turn that option off.`,
      inside: null,
      exclude: null,
    };
  }
  return NONE;
}

/** Canonical local path; missing trailing parts are kept as written. */
function canonicalLocal(value: string): string {
  let current = path.resolve(expandLocalPath(value));
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...rest);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

type RemoteExec = (command: string) => Promise<{ code: number | null; stdout?: string }>;

/** Canonical path on the server, or null when it cannot be read there. */
async function canonicalRemote(exec: RemoteExec, value: string): Promise<string | null> {
  // Like `canonicalLocal`: missing trailing parts are kept as written.
  const script =
    `p=${remotePathShellWord(value)}; r=; while [ ! -d "$p" ]; do ` +
    `r="/$(basename "$p")$r"; n=$(dirname "$p"); [ "$n" != "$p" ] || exit 1; p=$n; done; ` +
    `cd "$p" && d=$(pwd -P) && d="\${d%/}$r" && printf '%s\\n' "\${d:-/}"`;
  const result = await exec(`sh -c ${shellSingleQuote(script)}`).catch(() => null);
  const line = result?.code === 0 ? (result.stdout || '').replace(/\n$/, '') : '';
  return line.startsWith('/') ? line : null;
}

export function sameServer(a: EndpointServer, b: EndpointServer): boolean {
  if (!a || !b) return false;
  return a.id === b.id || (a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port);
}

/** Overlap of a path backup's endpoints; `NONE` when they are on different machines. */
export async function findPathOverlap(
  config: PathOverlapConfig,
  options: {
    sourceIsFile?: boolean;
    deleteExtraneous: boolean;
    /** Runs a command on the (shared) server; without it paths are compared as written. */
    exec?: RemoteExec | null;
  }
): Promise<PathOverlap> {
  if ((config.sourceType || 'path') !== 'path') return NONE;
  const sourceKind = config.sourceKind || 'server';
  const destinationKind = config.destinationKind || 'local';
  if (sourceKind !== destinationKind) return NONE;
  const rules = {
    sourceIsFile: options.sourceIsFile,
    versioned: Boolean(config.enableVersioning),
    deleteExtraneous: options.deleteExtraneous,
  };
  if (sourceKind === 'local') {
    return comparePaths({
      source: canonicalLocal(config.sourcePath),
      destination: canonicalLocal(config.destinationPath),
      ...rules,
    });
  }
  if (sourceKind !== 'server' || !sameServer(config.server, config.destinationServer)) return NONE;
  const [source, destination] = options.exec
    ? await Promise.all([
        canonicalRemote(options.exec, config.sourcePath),
        canonicalRemote(options.exec, config.destinationPath),
      ])
    : [null, null];
  return comparePaths({
    source: source && destination ? source : config.sourcePath,
    destination: source && destination ? destination : config.destinationPath,
    ...rules,
  });
}

/**
 * Add {@link PathOverlap.exclude} to the user's patterns, in place. The first
 * matching rule wins, so it goes before every user rule (a `+ …` rule must not
 * bring the destination back) but after the last `!`, which clears the list.
 */
export function addOverlapExclude(patterns: string[], exclude: string): void {
  patterns.splice(patterns.lastIndexOf('!') + 1, 0, exclude);
}

/** Log line for {@link PathOverlap.exclude}. */
export function overlapExcludeLog(destinationPath: string, exclude: string): string {
  return `The destination ${destinationPath} is inside the source: excluded from this backup (${exclude})`;
}
