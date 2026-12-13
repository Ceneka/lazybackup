/** Strip a leading `v` / `V` so GitHub tags compare with package.json. */
export function stripVersionPrefix(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

/** Major.minor.patch from a tag or package version. Null if unusable. */
export function parseSemver(raw: string): [number, number, number] | null {
  const s = stripVersionPrefix(raw)
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/** True when the tag has a semver pre-release suffix (`-beta`, `-rc.1`, …). */
export function isPrereleaseTag(raw: string): boolean {
  const s = stripVersionPrefix(raw)
  const m = s.match(/^\d+\.\d+\.\d+(.*)$/)
  if (!m) return false
  return m[1].startsWith('-')
}

/**
 * Compare two versions after stripping `v`. Returns 1 / 0 / -1, or null
 * when either side is not `major.minor.patch`. Never throws.
 */
export function compareSemver(a: string, b: string): number | null {
  try {
    const pa = parseSemver(a)
    const pb = parseSemver(b)
    if (!pa || !pb) return null
    for (let i = 0; i < 3; i++) {
      if (pa[i] > pb[i]) return 1
      if (pa[i] < pb[i]) return -1
    }
    return 0
  } catch {
    return null
  }
}

/**
 * True when `latest` is a newer stable semver than `current`.
 * Pre-release tags and malformed strings return false (never throws).
 */
export function isNewerVersion(latest: string, current: string): boolean {
  try {
    if (isPrereleaseTag(latest)) return false
    return compareSemver(latest, current) === 1
  } catch {
    return false
  }
}

export type SemverComparatorOperator = '<' | '<=' | '>' | '>=' | '='

export type SemverComparator = {
  operator: SemverComparatorOperator
  version: [number, number, number]
}

/**
 * Parse a semver range built only from comparator tokens — `<0.8.0`,
 * `<=1.2.3`, `>=0.7.0 <0.8.0` (whitespace or commas separate the tokens).
 * Returns null for anything else: caret/tilde/wildcard ranges, hyphens,
 * empty strings. Never throws.
 */
export function parseVersionRange(raw: string): SemverComparator[] | null {
  try {
    const tokens = raw.trim().split(/[\s,]+/).filter(Boolean)
    if (tokens.length === 0) return null
    const comparators: SemverComparator[] = []
    for (const token of tokens) {
      const match = token.match(/^(<=|>=|<|>|=)?v?(\d+)\.(\d+)\.(\d+)$/i)
      if (!match) return null
      const version = parseSemver(`${match[2]}.${match[3]}.${match[4]}`)
      if (!version) return null
      comparators.push({
        operator: (match[1] as SemverComparatorOperator | undefined) ?? '=',
        version,
      })
    }
    return comparators
  } catch {
    return null
  }
}

function comparatorMatches(
  version: [number, number, number],
  comparator: SemverComparator
): boolean {
  const target = comparator.version
  let order = 0
  for (let i = 0; i < 3; i++) {
    if (version[i] > target[i]) {
      order = 1
      break
    }
    if (version[i] < target[i]) {
      order = -1
      break
    }
  }
  switch (comparator.operator) {
    case '<':
      return order < 0
    case '<=':
      return order <= 0
    case '>':
      return order > 0
    case '>=':
      return order >= 0
    case '=':
      return order === 0
  }
}

/**
 * True when `version` satisfies every comparator in `range`. Malformed
 * version or range returns false and never throws.
 */
export function satisfiesVersionRange(version: string, range: string): boolean {
  try {
    const parsed = parseSemver(version)
    const comparators = parseVersionRange(range)
    if (!parsed || !comparators) return false
    return comparators.every((comparator) => comparatorMatches(parsed, comparator))
  } catch {
    return false
  }
}
