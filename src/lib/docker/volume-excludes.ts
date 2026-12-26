/**
 * Exclude patterns for Docker volume packs.
 *
 * The pack runs BusyBox tar in the alpine helper, whose `--exclude` is not
 * rsync's: a leading `/` or a trailing `/` matches nothing, `**` stops at `/`,
 * and a pattern is also tried against the root member `.`, so `.*` or `*`
 * empties the archive. BusyBox tries a pattern at every path component of
 * `./a/b` with `fnmatch(FNM_PATHNAME | FNM_LEADING_DIR)`; these translations
 * give rsync's meaning under those rules:
 * - an anchored pattern starts with `./`, any other one with `*` + `/` (some
 *   parent component, which the root member does not have);
 * - `**` is expanded to 1, 2, … path components;
 * - a directory-only pattern excludes what is inside the directory. The empty
 *   directory itself stays in the archive (BusyBox cannot test the type).
 */
import {
  byteStringToUtf8,
  parseExcludeRules,
  type ExcludeRule,
} from '@/lib/backup/exclude-patterns';

/** Total `**` expansions per pattern; deeper matches are kept, never dropped. */
const MAX_EXPANSIONS = 256;
const MAX_DOUBLE_STAR_DEPTH = 32;

/** Expand every `**` (or longer run) to `*`, `*` + `/*`, … */
function expandDoubleStars(pattern: string): string[] {
  const parts = pattern.split(/\*{2,}/);
  const gaps = parts.length - 1;
  if (gaps === 0) return [pattern];
  const depth = Math.max(
    1,
    Math.min(MAX_DOUBLE_STAR_DEPTH, Math.floor(MAX_EXPANSIONS ** (1 / gaps)))
  );
  let out = [parts[0]!];
  for (const part of parts.slice(1)) {
    out = out.flatMap((head) =>
      Array.from({ length: depth }, (_, extra) => `${head}*${'/*'.repeat(extra)}${part}`)
    );
  }
  return out.slice(0, MAX_EXPANSIONS);
}

function translateRule(rule: ExcludeRule): string[] {
  let { pattern, directoryOnly } = rule;
  if (!rule.wild) {
    // Without a wildcard rsync takes `\` literally; fnmatch would unescape it.
    pattern = pattern.replace(/\\/g, '\\\\');
  } else if (/\[[!^]?\]?[^\]]*\//.test(pattern.replace(/\[:\w+:\]/g, ''))) {
    return []; // A slash inside `[...]` never matches in rsync.
  } else if (/(?:^|[^\\])(?:\\\\)*\\$/.test(pattern)) {
    return []; // An escape with nothing after it never matches in rsync.
  }
  if (pattern.endsWith('/***')) {
    pattern = pattern.slice(0, -4);
    directoryOnly = true;
  }
  if (!rule.anchored && pattern.startsWith('**')) {
    // A leading `**` may match nothing or whole components, which the
    // try-at-every-component rule already covers.
    pattern = pattern.replace(/^(?:\*{2,}\/)+/, '').replace(/^\*{2,}/, '*');
  }
  if (!pattern) return [];
  // Everything below a match is excluded with it, so a final `**` is one `*`.
  pattern = pattern.replace(/\*{2,}$/, '*');
  const prefix = rule.anchored ? './' : '*/';
  return expandDoubleStars(pattern).map(
    (expanded) => `${prefix}${expanded}${directoryOnly ? '/*' : ''}`
  );
}

/**
 * Patterns that a volume pack applies: BusyBox has no `+ pattern` (keep) rule,
 * so the patterns after one, which it could override, are not applied.
 */
export function applicableVolumeExcludes(patterns: readonly string[]): string[] {
  const start = patterns.lastIndexOf('!') + 1;
  const active = patterns.slice(start);
  const include = active.findIndex((pattern) => pattern.startsWith('+ '));
  return include < 0 ? active : active.slice(0, include);
}

/** `--exclude` values for BusyBox tar equivalent to the rsync patterns. */
export function busyboxTarExcludes(patterns: readonly string[]): string[] {
  const out = new Set<string>();
  for (const rule of parseExcludeRules(applicableVolumeExcludes(patterns))) {
    for (const translated of translateRule(rule)) out.add(byteStringToUtf8(translated));
  }
  return [...out];
}
