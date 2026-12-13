import {
  compareSemver,
  parseSemver,
  parseVersionRange,
  satisfiesVersionRange,
  stripVersionPrefix,
} from './semver'

/**
 * Maintainer-curated security advisories, fetched alongside the GitHub
 * release check. The file lives at `security/advisories.json` in the repo.
 */
export const SECURITY_ADVISORIES_URL =
  'https://raw.githubusercontent.com/Ceneka/lazybackup/main/security/advisories.json'

export type AdvisorySeverity = 'low' | 'medium' | 'high' | 'critical'

export type SecurityAdvisory = {
  id: string
  severity: AdvisorySeverity
  summary: string
  /** Affected semver range, e.g. `<0.8.0` or `>=0.7.0 <0.8.0`. */
  affected: string
  /** First version without the issue. */
  fixed: string
  /** Advisory page (http/https); empty when the feed omitted a usable URL. */
  url: string
}

const SEVERITIES: readonly AdvisorySeverity[] = [
  'low',
  'medium',
  'high',
  'critical',
]

function isSeverity(value: unknown): value is AdvisorySeverity {
  return (
    typeof value === 'string' &&
    (SEVERITIES as readonly string[]).includes(value)
  )
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Parse a `{ "advisories": [...] }` payload. Malformed entries and payloads
 * are skipped; an error or garbage returns `[]` and never throws. Duplicate
 * ids keep the first entry.
 */
export function parseAdvisoryFeed(payload: unknown): SecurityAdvisory[] {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return []
    }
    const list = (payload as { advisories?: unknown }).advisories
    if (!Array.isArray(list)) return []

    const advisories: SecurityAdvisory[] = []
    const seen = new Set<string>()

    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const entry = raw as Record<string, unknown>
      const id = cleanString(entry.id)
      const severity = entry.severity
      const summary = cleanString(entry.summary)
      const affected = cleanString(entry.affected)
      const fixed = stripVersionPrefix(cleanString(entry.fixed))
      const url = cleanString(entry.url)

      if (!id || !summary || !affected || !fixed) continue
      if (!isSeverity(severity)) continue
      // Only plain comparator ranges are understood; anything else is
      // ignored rather than matched loosely (a wrong match is worse than a
      // missing advisory).
      if (!parseVersionRange(affected)) continue
      if (!parseSemver(fixed)) continue
      if (seen.has(id)) continue

      seen.add(id)
      advisories.push({
        id,
        severity,
        summary,
        affected,
        fixed,
        url: isHttpUrl(url) ? url : '',
      })
    }

    return advisories
  } catch {
    return []
  }
}

/** Advisories whose `affected` range includes `current`, in feed order. */
export function advisoriesAffecting(
  advisories: readonly SecurityAdvisory[],
  current: string
): SecurityAdvisory[] {
  try {
    return advisories.filter((advisory) =>
      satisfiesVersionRange(current, advisory.affected)
    )
  } catch {
    return []
  }
}

/** Highest `fixed` version across advisories; null when there are none. */
export function latestFixedVersion(
  advisories: readonly SecurityAdvisory[]
): string | null {
  let latest: string | null = null
  for (const advisory of advisories) {
    if (!parseSemver(advisory.fixed)) continue
    if (latest === null || compareSemver(advisory.fixed, latest) === 1) {
      latest = stripVersionPrefix(advisory.fixed)
    }
  }
  return latest
}

/** Worst severity present; null for an empty list. */
export function worstAdvisorySeverity(
  advisories: readonly SecurityAdvisory[]
): AdvisorySeverity | null {
  let worst: AdvisorySeverity | null = null
  for (const advisory of advisories) {
    if (!worst || SEVERITIES.indexOf(advisory.severity) > SEVERITIES.indexOf(worst)) {
      worst = advisory.severity
    }
  }
  return worst
}
