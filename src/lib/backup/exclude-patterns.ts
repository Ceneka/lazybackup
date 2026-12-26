/**
 * rsync-compatible matcher for the newline-separated exclude patterns stored
 * on a backup config. Used by the local→S3 uploader, which lists files itself
 * instead of handing them to rsync.
 *
 * Semantics follow rsync `--exclude=PATTERN`:
 * - a pattern without `/` (or `**`) matches a path component at any depth;
 * - a pattern with `/` matches the path from the transfer root when it starts
 *   with `/`, and a path suffix at a component boundary otherwise;
 * - a trailing `/` matches directories only;
 * - `*`/`?`/`[...]` stop at `/`, `**` crosses directories; a leading
 *   double-star slash matches zero or more directories, a mid-pattern one at
 *   least one directory;
 * - a trailing `/***` matches the directory and everything under it;
 * - `\` escapes the next character only when the pattern has a wildcard;
 * - excluding a directory skips its whole subtree.
 */

type CompiledExclude = {
  regex: RegExp;
  directoryOnly: boolean;
  matchBasename: boolean;
};

function escapeRegexChar(char: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
}

function translateCharClass(
  pattern: string,
  start: number
): { source: string; end: number } {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === '!' || pattern[i] === '^') {
    negated = true;
    i += 1;
  }
  let body = '';
  if (pattern[i] === ']') {
    body += '\\]';
    i += 1;
  }
  let closed = false;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === ']') {
      closed = true;
      break;
    }
    if (ch === '[' && pattern[i + 1] === ':') {
      const close = pattern.indexOf(':]', i + 2);
      if (close !== -1) {
        body += pattern.slice(i, close + 2);
        i = close + 2;
        continue;
      }
    }
    if (ch === '\\' && i + 1 < pattern.length) {
      body += `\\${pattern[i + 1]}`;
      i += 2;
      continue;
    }
    body += ch === '[' ? '\\[' : ch;
    i += 1;
  }
  if (!closed) return { source: '\\[', end: start };
  if (negated) {
    const slash = body.includes('/') ? '' : '/';
    return { source: `[^${slash}${body}]`, end: i };
  }
  return { source: `[${body}]`, end: i };
}

function translateWildcards(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      let stars = 1;
      while (pattern[i + 1] === '*') {
        stars += 1;
        i += 1;
      }
      if (stars >= 2 && pattern[i + 1] === '/') {
        i += 1;
        if (out === '') {
          // Leading `**/x` matches `x` at the transfer root too.
          out += '(?:.+/)?';
        } else if (out.endsWith('/')) {
          // Mid-pattern `a/**/b`: rsync requires at least one directory, so
          // `a/x/b` and `a/x/y/b` match but `a/b` does not.
          out += '.+/';
        } else {
          out += '.*/';
        }
      } else {
        out += stars >= 2 ? '.*' : '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const cls = translateCharClass(pattern, i);
      out += cls.source;
      i = cls.end;
    } else if (ch === '\\' && i + 1 < pattern.length) {
      i += 1;
      out += escapeRegexChar(pattern[i]!);
    } else {
      out += escapeRegexChar(ch);
    }
  }
  return out;
}

function compileExclude(raw: string): CompiledExclude | null {
  let pattern = raw;
  if (!pattern) return null;
  while (pattern.startsWith('./')) pattern = pattern.slice(2);
  if (!pattern) return null;

  let directoryOnly = false;
  if (pattern.endsWith('/***')) {
    pattern = pattern.slice(0, -4);
    directoryOnly = true;
  } else if (pattern.endsWith('/')) {
    directoryOnly = true;
    pattern = pattern.replace(/\/+$/, '');
  }

  let anchored = false;
  if (pattern.startsWith('/')) {
    anchored = true;
    pattern = pattern.replace(/^\/+/, '');
  }
  if (!pattern) return null;

  if (!anchored) {
    pattern = pattern.replace(/^(?:\*\*\/)+/, '');
    if (!pattern) return null;
  }

  const hasSlash = pattern.includes('/');
  const hasDoubleStar = pattern.includes('**');
  const matchBasename = !anchored && !hasSlash && !hasDoubleStar;
  // rsync compares a pattern without wildcards as plain text, backslashes included.
  const source = /[*?[]/.test(raw)
    ? translateWildcards(pattern)
    : [...pattern].map(escapeRegexChar).join('');
  let regexSource: string;
  if (matchBasename || anchored) {
    regexSource = `^${source}$`;
  } else {
    regexSource = `(?:^|.*/)${source}$`;
  }

  return {
    regex: new RegExp(regexSource),
    directoryOnly,
    matchBasename,
  };
}

export type ExcludeMatcher = (relativePath: string, isDirectory?: boolean) => boolean;

/**
 * Build a matcher for posix relative paths under the transfer root. It checks
 * every path prefix, matching rsync's top-down walk where an excluded
 * directory is never descended into.
 */
export function createExcludeMatcher(patterns: readonly string[]): ExcludeMatcher {
  const compiled = patterns
    .map(compileExclude)
    .filter((entry): entry is CompiledExclude => entry !== null);
  if (compiled.length === 0) return () => false;

  return (relativePath: string, isDirectory = false): boolean => {
    const normalized = relativePath
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .replace(/\/+$/, '');
    if (!normalized) return false;
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0) return false;

    let prefix = '';
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const prefixIsDir = i < segments.length - 1 || isDirectory;
      for (const entry of compiled) {
        if (entry.directoryOnly && !prefixIsDir) continue;
        const target = entry.matchBasename ? segment : prefix;
        if (entry.regex.test(target)) return true;
      }
    }
    return false;
  };
}
