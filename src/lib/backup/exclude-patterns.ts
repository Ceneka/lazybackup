/**
 * rsync-compatible matcher for the newline-separated exclude patterns stored
 * on a backup config. Used wherever LazyBackup lists files itself instead of
 * handing them to rsync, so a pattern means the same in every mode.
 *
 * It follows `rule_matches()`/`wildmatch()` of rsync `--exclude=PATTERN`:
 * - a pattern without `/` (or `**`) matches a path component at any depth;
 * - a leading `/` anchors the pattern to the transfer root; any other pattern
 *   with `/` matches the last components of a path. `./x` is therefore not an
 *   anchored `x`: it matches nothing, like in rsync;
 * - one trailing `/` matches directories only;
 * - `*`/`?`/`[...]` stop at `/`, `**` crosses directories;
 * - a trailing `/***` matches the directory and everything under it;
 * - `\\` escapes only in patterns with a wildcard; elsewhere it is a character;
 * - matching is per byte: `?` is one byte, so `caf?` does not match `café`;
 * - `- x` equals `x`, `+ x` keeps what a later pattern would exclude, and `!`
 *   drops the patterns before it;
 * - excluding a directory skips its whole subtree.
 */

/** One parsed `--exclude` value (strings hold one byte per char, latin1). */
export type ExcludeRule = {
  /** `+ pattern`: keep the path, whatever later rules say. */
  include: boolean;
  /** Pattern without prefix, leading `/` (see `anchored`) and one trailing `/`. */
  pattern: string;
  anchored: boolean;
  directoryOnly: boolean;
  /** Has `*`, `?` or `[` (only then `\\` escapes). */
  wild: boolean;
  /** Has `**`. */
  wild2: boolean;
};

/** One byte per character, so regexes and lengths work on bytes like rsync. */
function toByteString(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^[\x00-\x7f]*$/.test(value) ? value : Buffer.from(value, 'utf8').toString('latin1');
}

/** Undo {@link toByteString} for a parsed pattern (e.g. to put it in a command). */
export function byteStringToUtf8(value: string): string {
  return Buffer.from(value, 'latin1').toString('utf8');
}

export function parseExcludeRules(patterns: readonly string[]): ExcludeRule[] {
  let rules: ExcludeRule[] = [];
  for (const raw of patterns) {
    if (!raw) continue;
    if (raw === '!') {
      rules = [];
      continue;
    }
    const include = raw.startsWith('+ ');
    let pattern = toByteString(include || raw.startsWith('- ') ? raw.slice(2) : raw);
    const directoryOnly = pattern.length > 1 && pattern.endsWith('/');
    if (directoryOnly) pattern = pattern.slice(0, -1);
    const wild = /[*?[]/.test(pattern);
    const wild2 = pattern.includes('**');
    const anchored = pattern.startsWith('/');
    if (anchored) pattern = pattern.slice(1);
    if (!pattern) continue;
    rules.push({ include, pattern, anchored, directoryOnly, wild, wild2 });
  }
  return rules;
}

const POSIX_CLASSES: Record<string, RegExp> = {
  alnum: /[0-9A-Za-z]/,
  alpha: /[A-Za-z]/,
  blank: /[ \t]/,
  cntrl: /[\x00-\x1f\x7f]/, // eslint-disable-line no-control-regex
  digit: /[0-9]/,
  graph: /[!-~]/,
  lower: /[a-z]/,
  print: /[ -~]/,
  punct: /[!-/:-@[-`{-~]/,
  space: /[ \t-\r]/,
  upper: /[A-Z]/,
  xdigit: /[0-9A-Fa-f]/,
};

const byteEscape = (code: number) => `\\x${code.toString(16).padStart(2, '0')}`;

/** Parse `[...]` at `start`; null when rsync would never match it (unclosed, bad class). */
function translateCharClass(
  pattern: string,
  start: number
): { source: string; end: number } | null {
  let i = start + 1;
  const negated = pattern[i] === '!' || pattern[i] === '^';
  if (negated) i += 1;
  const members = new Set<number>();
  let previous = -1;
  for (let first = true; first || pattern[i] !== ']'; first = false) {
    if (i >= pattern.length) return null;
    let ch = pattern[i]!;
    if (ch === '[' && pattern[i + 1] === ':') {
      const close = pattern.indexOf(']', i + 2);
      if (close < 0) return null;
      if (close > i + 2 && pattern[close - 1] === ':') {
        const posixClass = POSIX_CLASSES[pattern.slice(i + 2, close - 1)];
        if (!posixClass) return null;
        for (let code = 0; code < 256; code += 1) {
          if (posixClass.test(String.fromCharCode(code))) members.add(code);
        }
        previous = -1;
        i = close + 1;
        continue;
      }
    } else if (ch === '-' && previous >= 0 && i + 1 < pattern.length && pattern[i + 1] !== ']') {
      i += 1;
      if (pattern[i] === '\\') i += 1;
      if (i >= pattern.length) return null;
      const last = pattern.charCodeAt(i);
      for (let code = previous; code <= last; code += 1) members.add(code);
      previous = -1;
      i += 1;
      continue;
    } else if (ch === '\\') {
      i += 1;
      if (i >= pattern.length) return null;
      ch = pattern[i]!;
    }
    previous = ch.charCodeAt(0);
    members.add(previous);
    i += 1;
  }
  let body = '';
  for (let code = 1; code < 256; code += 1) {
    // A class never matches `/`.
    if (code !== 0x2f && members.has(code) !== negated) body += byteEscape(code);
  }
  return { source: body ? `[${body}]` : '(?!)', end: i };
}

/** Regex source of a wildcard pattern; null when it can never match. */
function translateWildcards(pattern: string): string | null {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '*') {
      let stars = 1;
      while (pattern[i + 1] === '*') {
        stars += 1;
        i += 1;
      }
      out += stars >= 2 ? '.*' : '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const cls = translateCharClass(pattern, i);
      if (!cls) return null;
      out += cls.source;
      i = cls.end;
    } else {
      if (ch === '\\') i += 1;
      if (i >= pattern.length) return null;
      out += byteEscape(pattern.charCodeAt(i));
    }
  }
  return out;
}

type RuleTest = (path: string, name: string, isDirectory: boolean) => boolean;

/** Compile one rule into a test of a full relative path and its last component. */
function compileRule(rule: ExcludeRule): RuleTest | null {
  const { pattern, anchored, directoryOnly, wild, wild2 } = rule;
  let test: RuleTest;
  if (!anchored && !pattern.includes('/') && !wild2) {
    if (wild) {
      const source = translateWildcards(pattern);
      if (source === null) return null;
      const regex = new RegExp(`^${source}$`, 's');
      test = (_path, name) => regex.test(name);
    } else {
      test = (_path, name) => name === pattern;
    }
  } else if (!wild) {
    const suffix = `/${pattern}`;
    test = anchored
      ? (path) => path === pattern
      : (path) => path === pattern || path.endsWith(suffix);
  } else {
    const source = translateWildcards(pattern);
    if (source === null) return null;
    // rsync compares as many components as the pattern has slashes, and a
    // slash written inside `[...]` never matches one.
    if (!anchored && !wild2 && source.split('\\x2f').length !== pattern.split('/').length) {
      return null;
    }
    // `**` at the start may also match the (virtual) slash before the path.
    const slashPrefix = !anchored && pattern.startsWith('**');
    // `dir/***` matches the directory itself through a virtual trailing slash.
    const slashSuffix = pattern.endsWith('***');
    const regex = new RegExp(`^${anchored || slashPrefix ? '' : '(?:.*/)?'}${source}$`, 's');
    test = (path, _name, isDirectory) =>
      regex.test(`${slashPrefix ? '/' : ''}${path}${slashSuffix && isDirectory ? '/' : ''}`);
  }
  return directoryOnly
    ? (path, name, isDirectory) => isDirectory && test(path, name, isDirectory)
    : test;
}

export type ExcludeMatcher = (relativePath: string, isDirectory?: boolean) => boolean;

/**
 * Build a matcher for posix relative paths under the transfer root. It checks
 * every path prefix, matching rsync's top-down walk where an excluded
 * directory is never descended into.
 */
export function createExcludeMatcher(patterns: readonly string[]): ExcludeMatcher {
  const compiled: Array<{ include: boolean; test: RuleTest }> = [];
  for (const rule of parseExcludeRules(patterns)) {
    const test = compileRule(rule);
    if (test) compiled.push({ include: rule.include, test });
  }
  if (!compiled.some((rule) => !rule.include)) return () => false;

  return (relativePath: string, isDirectory = false): boolean => {
    const segments = toByteString(relativePath)
      .split('/')
      .filter((segment) => segment && segment !== '.');
    let prefix = '';
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const prefixIsDir = i < segments.length - 1 || isDirectory;
      const rule = compiled.find((entry) => entry.test(prefix, segment, prefixIsDir));
      if (rule && !rule.include) return true;
    }
    return false;
  };
}
