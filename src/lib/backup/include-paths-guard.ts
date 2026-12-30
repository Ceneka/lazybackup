/**
 * Pre-run / Validate check for `includePaths`: every selected path must exist
 * in the source before the destination is touched. A parent component that is
 * a symlink is refused because links are not followed (rsync would copy
 * nothing under it). Inconclusive probes only warn and let the transfer decide.
 */
import fs from 'fs/promises';
import path from 'path';
import { expandLocalPath } from '@/lib/backup/local-paths';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';

export type IncludePathsProbeResult =
  | { state: 'ok' }
  | { state: 'missing'; paths: string[] }
  | { state: 'symlink-parent'; path: string; parent: string }
  | { state: 'not-folder'; sourcePath: string }
  | { state: 'unknown'; reason: string };

export type IncludePathsExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

export type IncludePathsRemoteExec = (
  command: string,
  stdin: string
) => Promise<IncludePathsExecResult>;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Check the selected relative paths under a local source folder. */
export async function probeLocalIncludePaths(
  rootPath: string,
  includePaths: readonly string[]
): Promise<IncludePathsProbeResult> {
  let rootStat;
  try {
    rootStat = await fs.stat(rootPath);
  } catch (error) {
    return {
      state: 'unknown',
      reason: `could not read source folder ${rootPath}: ${describeError(error)}`,
    };
  }
  if (!rootStat.isDirectory()) {
    return { state: 'not-folder', sourcePath: rootPath };
  }

  const missing: string[] = [];
  for (const relative of includePaths) {
    const parts = relative.split('/').filter(Boolean);
    let current = rootPath;
    for (let i = 0; i < parts.length; i += 1) {
      current = path.join(current, parts[i]!);
      let stat;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          missing.push(relative);
          break;
        }
        return {
          state: 'unknown',
          reason: `could not check ${relative}: ${describeError(error)}`,
        };
      }
      if (stat.isSymbolicLink() && i < parts.length - 1) {
        return {
          state: 'symlink-parent',
          path: relative,
          parent: parts.slice(0, i + 1).join('/'),
        };
      }
      if (i < parts.length - 1 && !stat.isDirectory()) {
        missing.push(relative);
        break;
      }
    }
  }
  return missing.length > 0 ? { state: 'missing', paths: missing } : { state: 'ok' };
}

/**
 * Remote shell script reading relative paths (one per line) from stdin and
 * printing one status per path: `K` exists, `M` missing, `L<n>` component `<n>`
 * is a symlink, `U` inconclusive. Root-level `F` = source is not a folder,
 * `R` = source folder unreadable/missing. POSIX sh (BusyBox/BSD/dash).
 */
export function buildRemoteIncludePathsScript(remotePath: string): string {
  const root = remotePathShellWord(remotePath);
  return [
    `root=${root}`,
    `if [ ! -e "$root" ]; then printf 'R\\n'; exit 0; fi`,
    `if [ ! -d "$root" ]; then printf 'F\\n'; exit 0; fi`,
    `while IFS= read -r rel || [ -n "$rel" ]; do`,
    `  cur="$root"; rest="$rel"; prev="$root"; compno=0; st=U`,
    `  while :; do`,
    `    case "$rest" in`,
    `      */*) comp="\${rest%%/*}"; rest="\${rest#*/}"; last=0 ;;`,
    `      *) comp="$rest"; rest=""; last=1 ;;`,
    `    esac`,
    `    [ -n "$comp" ] || { st=M; break; }`,
    `    compno=$((compno + 1))`,
    `    cur="$cur/$comp"`,
    `    if [ -L "$cur" ]; then`,
    `      if [ "$last" -eq 1 ]; then st=K; else st=L$compno; fi`,
    `      break`,
    `    fi`,
    `    if [ -e "$cur" ]; then`,
    `      if [ "$last" -eq 1 ]; then st=K; break; fi`,
    `      if [ ! -d "$cur" ]; then st=M; break; fi`,
    `    else`,
    `      if [ -d "$prev" ] && [ ! -x "$prev" ]; then st=U; else st=M; fi`,
    `      break`,
    `    fi`,
    `    prev="$cur"`,
    `  done`,
    `  printf '%s\\n' "$st"`,
    `done`,
  ].join('\n');
}

/** One SSH command for all include paths; the paths go over stdin (bounded argv). */
export function buildRemoteIncludePathsCommand(remotePath: string): string {
  return `sh -lc ${shellSingleQuote(buildRemoteIncludePathsScript(remotePath))}`;
}

export function parseRemoteIncludePathsResult(
  result: IncludePathsExecResult,
  includePaths: readonly string[]
): IncludePathsProbeResult {
  if (result.code !== 0) {
    const detail = result.stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-1)[0];
    return {
      state: 'unknown',
      reason: detail
        ? `SSH command failed: ${detail}`
        : `SSH command exited with ${result.code ?? 'unknown'}`,
    };
  }
  const lines = result.stdout.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 1 && lines[0] === 'F') {
    return { state: 'not-folder', sourcePath: '' };
  }
  if (lines.length === 1 && lines[0] === 'R') {
    return { state: 'unknown', reason: 'could not read the source folder on the server' };
  }
  if (lines.length !== includePaths.length) {
    return {
      state: 'unknown',
      reason: 'unexpected output from the include-path check on the server',
    };
  }
  const missing: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const token = lines[i]!;
    if (token === 'K') continue;
    if (token === 'M') {
      missing.push(includePaths[i]!);
      continue;
    }
    if (token === 'U') {
      return {
        state: 'unknown',
        reason: `could not check ${includePaths[i]} (permission denied or unreadable parent?)`,
      };
    }
    if (token.startsWith('L')) {
      const component = Number(token.slice(1));
      const parts = includePaths[i]!.split('/');
      if (Number.isInteger(component) && component >= 1 && component < parts.length) {
        return {
          state: 'symlink-parent',
          path: includePaths[i]!,
          parent: parts.slice(0, component).join('/'),
        };
      }
    }
    return {
      state: 'unknown',
      reason: 'unexpected output from the include-path check on the server',
    };
  }
  return missing.length > 0 ? { state: 'missing', paths: missing } : { state: 'ok' };
}

/** Check include paths on either this host or the source server. */
export async function checkIncludePaths(options: {
  sourceKind: string;
  sourcePath: string;
  includePaths: readonly string[];
  remoteExec?: IncludePathsRemoteExec;
}): Promise<IncludePathsProbeResult> {
  if (options.sourceKind === 'server') {
    if (!options.remoteExec) {
      return { state: 'unknown', reason: 'no SSH connection available' };
    }
    try {
      const result = await options.remoteExec(
        buildRemoteIncludePathsCommand(options.sourcePath),
        options.includePaths.length > 0 ? `${options.includePaths.join('\n')}\n` : ''
      );
      const parsed = parseRemoteIncludePathsResult(result, options.includePaths);
      if (parsed.state === 'not-folder') {
        return { state: 'not-folder', sourcePath: options.sourcePath };
      }
      return parsed;
    } catch (error) {
      return { state: 'unknown', reason: describeError(error) };
    }
  }
  try {
    return await probeLocalIncludePaths(
      expandLocalPath(options.sourcePath),
      options.includePaths
    );
  } catch (error) {
    return { state: 'unknown', reason: describeError(error) };
  }
}

function formatPathList(paths: readonly string[]): string {
  const shown = paths.slice(0, 10);
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

export type IncludePathsVerdict = {
  /** Fails the run / validation. */
  error: string | null;
  /** Log line / warning; the transfer still runs. */
  warning: string | null;
};

export function evaluateIncludePathsProbe(
  result: IncludePathsProbeResult,
  options: { allowEmptySource: boolean }
): IncludePathsVerdict {
  switch (result.state) {
    case 'ok':
      return { error: null, warning: null };
    case 'unknown':
      return {
        error: null,
        warning: `Could not check whether the selected folders exist: ${result.reason}`,
      };
    case 'not-folder':
      return {
        error:
          `Only these folders cannot be used when the source is a single file (${result.sourcePath}). ` +
          'Choose the folder that contains it or clear "Only these folders" (includePaths). Nothing was changed at the destination.',
        warning: null,
      };
    case 'symlink-parent':
      return {
        error:
          `Only these folders: ${result.path} goes through a symbolic link (${result.parent}); ` +
          'symbolic links are not followed (rsync would copy nothing there). Use the real folder path or clear "Only these folders". Nothing was changed at the destination.',
        warning: null,
      };
    case 'missing': {
      const base = `Only these folders: not found in the source: ${formatPathList(result.paths)} (renamed, deleted or not mounted?)`;
      if (options.allowEmptySource) {
        return {
          error: null,
          warning: `${base} Continuing because empty source is allowed.`,
        };
      }
      return {
        error: `${base}. Nothing was changed at the destination.`,
        warning: null,
      };
    }
  }
}
