/**
 * Per-backup folder selection (`includePaths`): only the listed files/folders
 * under the source are copied. Names are literal (no globs), one per line.
 *
 * The rules compile to the same rsync filter syntax our matcher
 * (`exclude-patterns.ts`) and `rsync --exclude` both understand.
 */

export const MAX_INCLUDE_PATHS = 200;

export class IncludePathsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IncludePathsError';
  }
}

/** True when the text has at least one non-empty line (CR tolerated). */
export function hasIncludePathLines(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw
    .split('\n')
    .some((line) => line.replace(/\r+$/, '').trim() !== '');
}

function absoluteSegments(value: string): string[] | null {
  if (!value.startsWith('/')) return null;
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * Parse and normalize the stored/entered include paths:
 * - split lines, drop empty lines and a trailing CR
 * - strip leading `./`, trailing `/`, duplicate slashes and `.` segments
 * - an absolute path inside `sourcePath` becomes relative to it
 * - duplicate paths and paths covered by a selected ancestor are dropped
 *
 * Throws {@link IncludePathsError} for `..`, NUL, a path equal to the source
 * root, an absolute path outside the source, or more than
 * {@link MAX_INCLUDE_PATHS} remaining paths.
 */
export function parseIncludePaths(
  raw: string | null | undefined,
  sourcePath?: string | null
): string[] {
  if (!raw) return [];
  const sourceRoot = sourcePath ? absoluteSegments(sourcePath) : null;
  const parsed: string[] = [];
  const lines = raw.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!;
    line = line.replace(/\r+$/, '');
    if (line.trim() === '') continue;
    if (line.includes('\0')) {
      throw new IncludePathsError(
        `Line ${index + 1} of includePaths contains a NUL byte.`
      );
    }
    const absolute = line.startsWith('/');
    const segments: string[] = [];
    for (const segment of line.split('/')) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        throw new IncludePathsError(
          `"${line}" contains ".."; include paths must stay inside the source folder.`
        );
      }
      segments.push(segment);
    }
    if (absolute) {
      if (!sourceRoot) {
        throw new IncludePathsError(
          `"${line}" is an absolute path, but the source folder is not; use a path relative to the source folder.`
        );
      }
      const inside =
        segments.length >= sourceRoot.length &&
        sourceRoot.every((segment, i) => segments[i] === segment);
      if (!inside) {
        throw new IncludePathsError(
          `"${line}" is outside the source folder (${sourcePath}); only paths inside it can be selected.`
        );
      }
      if (segments.length === sourceRoot.length) {
        throw new IncludePathsError(
          `"${line}" is the source folder itself; list folders or files inside it.`
        );
      }
      parsed.push(segments.slice(sourceRoot.length).join('/'));
    } else {
      if (segments.length === 0) {
        throw new IncludePathsError(
          `"${line}" is the source folder itself; list folders or files inside it.`
        );
      }
      parsed.push(segments.join('/'));
    }
  }

  const unique = [...new Set(parsed)];
  const selected = new Set(unique);
  const kept = unique.filter((entry) => {
    let slash = entry.lastIndexOf('/');
    while (slash > 0) {
      if (selected.has(entry.slice(0, slash))) return false;
      slash = entry.slice(0, slash).lastIndexOf('/');
    }
    return true;
  });
  if (kept.length > MAX_INCLUDE_PATHS) {
    throw new IncludePathsError(
      `Too many paths (${kept.length}); at most ${MAX_INCLUDE_PATHS} can be listed.`
    );
  }
  return kept;
}

/** Normalized stored column value (`null` when nothing is selected). */
export function normalizeIncludePathsValue(
  raw: string | null | undefined,
  sourcePath?: string | null
): string | null {
  const paths = parseIncludePaths(raw, sourcePath);
  return paths.length > 0 ? paths.join('\n') : null;
}

const WILDCARD = /[*?[]/;
const ESCAPE_ALL = /[\\*?[\]]/g;

/** Escape a name for a pattern that does or might contain wildcards. */
function escapeLiteralName(name: string): string {
  return WILDCARD.test(name) ? name.replace(ESCAPE_ALL, '\\$&') : name;
}

/** Escape a directory name for a pattern that appends `/*` (always wild). */
function escapeInWildPattern(value: string): string {
  return value.replace(ESCAPE_ALL, '\\$&');
}

/**
 * Compile normalized include paths into rsync filter patterns. Every include
 * rule (`+ /a/`, `+ /a/b`) comes first, then one exclude per branch directory
 * (`/a/*`, `/*`).
 */
export function includePathRules(paths: readonly string[]): string[] {
  const includeRules: string[] = [];
  const excludeRules: string[] = [];
  const seenIncludes = new Set<string>();
  const seenExcludes = new Set<string>();
  const addInclude = (rule: string) => {
    if (seenIncludes.has(rule)) return;
    seenIncludes.add(rule);
    includeRules.push(rule);
  };
  const addExclude = (rule: string) => {
    if (seenExcludes.has(rule)) return;
    seenExcludes.add(rule);
    excludeRules.push(rule);
  };

  for (const path of paths) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    const ancestors: string[] = [];
    for (let i = 1; i < parts.length; i += 1) {
      ancestors.push(parts.slice(0, i).join('/'));
    }
    for (const ancestor of ancestors) {
      addInclude(`+ /${escapeLiteralName(ancestor)}/`);
    }
    addInclude(`+ /${escapeLiteralName(path)}`);
    // Deepest branch first, root last; deduped across overlapping picks.
    for (const ancestor of [...ancestors].reverse()) {
      addExclude(`/${escapeInWildPattern(ancestor)}/*`);
    }
    addExclude('/*');
  }
  return [...includeRules, ...excludeRules];
}

/**
 * Combine the generated include rules with the user's exclude patterns.
 * `!` clears all patterns before it, so a user `!` would wipe the include
 * rules; we keep only the patterns after the last `!` (its effect survives).
 * Without include paths the user patterns are returned unchanged.
 */
export function composeSourceFilters(
  includePaths: readonly string[],
  excludePatterns: readonly string[]
): string[] {
  if (includePaths.length === 0) return [...excludePatterns];
  const rules = includePathRules(includePaths);
  let lastReset = -1;
  for (let i = 0; i < excludePatterns.length; i += 1) {
    if (excludePatterns[i] === '!') lastReset = i;
  }
  return [...rules, ...excludePatterns.slice(lastReset + 1)];
}
