import { APP_NAME, APP_VERSION } from '@/lib/app-version'
import {
  advisoriesAffecting,
  parseAdvisoryFeed,
  SECURITY_ADVISORIES_URL,
  type SecurityAdvisory,
} from './advisories'
import { isNewerVersion, isPrereleaseTag, parseSemver, stripVersionPrefix } from './semver'

export const GITHUB_RELEASES_LATEST_URL =
  'https://api.github.com/repos/Ceneka/lazybackup/releases/latest'

/** In-memory TTL for GitHub latest + advisories. Shared by the UI, Status and metrics. */
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000

/** Minimum age before an explicit refresh is allowed to hit GitHub again. */
export const UPDATE_REFRESH_MIN_AGE_MS = 60 * 1000

const FETCH_TIMEOUT_MS = 5_000

export type AppUpdateStatus = 'ok' | 'unknown' | 'disabled'

export type AppUpdateInfo = {
  current: string
  latest: string | null
  htmlUrl: string | null
  updateAvailable: boolean
  status: AppUpdateStatus
  checkedAt: string
  /** Advisories whose range affects `current` (feed may be unavailable). */
  advisories: SecurityAdvisory[]
}

type GithubReleasePayload = {
  tag_name?: unknown
  html_url?: unknown
  prerelease?: unknown
}

type CacheEntry = {
  at: number
  value: AppUpdateInfo
}

type UpdateCheckStore = {
  cache: CacheEntry | null
  inflight: Promise<AppUpdateInfo> | null
}

type GlobalWithUpdateCheck = typeof globalThis & {
  __lazybackupUpdateCheck?: UpdateCheckStore
}

// Instrumentation and route handlers can load separate module copies; share via globalThis.
function updateCheckStore(): UpdateCheckStore {
  const g = globalThis as GlobalWithUpdateCheck
  g.__lazybackupUpdateCheck ??= { cache: null, inflight: null }
  return g.__lazybackupUpdateCheck
}

export function clearUpdateCheckCache(): void {
  const store = updateCheckStore()
  store.cache = null
  store.inflight = null
}

/**
 * `DISABLE_UPDATE_CHECK=true` stops every outbound update/security request.
 * Anything else (unset, `0`, `false`) leaves the check on.
 */
export function isUpdateCheckEnabled(env: {
  DISABLE_UPDATE_CHECK?: string
} = { DISABLE_UPDATE_CHECK: process.env.DISABLE_UPDATE_CHECK }): boolean {
  const raw = env.DISABLE_UPDATE_CHECK?.trim().toLowerCase()
  return !(raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on')
}

function unknownInfo(current: string, checkedAt: Date): AppUpdateInfo {
  return {
    current,
    latest: null,
    htmlUrl: null,
    updateAvailable: false,
    status: 'unknown',
    checkedAt: checkedAt.toISOString(),
    advisories: [],
  }
}

function disabledInfo(current: string, checkedAt: Date): AppUpdateInfo {
  return {
    ...unknownInfo(current, checkedAt),
    status: 'disabled',
  }
}

function githubUserAgent(): string {
  return `${APP_NAME}/${APP_VERSION} (+https://github.com/Ceneka/lazybackup)`
}

/** Map a GitHub release JSON body to update info. Never throws. */
export function updateFromGithubRelease(
  payload: unknown,
  current: string,
  checkedAt: Date = new Date()
): AppUpdateInfo {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return unknownInfo(current, checkedAt)
    }
    const body = payload as GithubReleasePayload
    if (body.prerelease === true) {
      return unknownInfo(current, checkedAt)
    }
    const tag = typeof body.tag_name === 'string' ? body.tag_name.trim() : ''
    const htmlUrl = typeof body.html_url === 'string' ? body.html_url.trim() : ''
    if (!tag || isPrereleaseTag(tag) || !parseSemver(tag)) {
      return unknownInfo(current, checkedAt)
    }
    const latest = stripVersionPrefix(tag)
    const updateAvailable = isNewerVersion(tag, current)
    return {
      current,
      latest,
      htmlUrl: htmlUrl || null,
      updateAvailable,
      status: 'ok',
      checkedAt: checkedAt.toISOString(),
      advisories: [],
    }
  } catch {
    return unknownInfo(current, checkedAt)
  }
}

async function fetchJson(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>
): Promise<unknown> {
  try {
    const res = await fetcher(url, {
      headers: { ...headers, 'User-Agent': githubUserAgent() },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

async function fetchAdvisories(fetcher: typeof fetch): Promise<SecurityAdvisory[]> {
  const payload = await fetchJson(fetcher, SECURITY_ADVISORIES_URL, {
    Accept: 'application/json',
  })
  return parseAdvisoryFeed(payload)
}

async function fetchLatestFromGithub(
  fetcher: typeof fetch,
  current: string,
  checkedAt: Date
): Promise<AppUpdateInfo> {
  const payload = await fetchJson(fetcher, GITHUB_RELEASES_LATEST_URL, {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  })
  if (payload === null) return unknownInfo(current, checkedAt)
  return updateFromGithubRelease(payload, current, checkedAt)
}

/**
 * Latest GitHub release + maintainer advisories vs running APP_VERSION.
 * Cached ~24h in-process (globalThis, one cache for every module copy).
 * Failures (offline, rate-limit, 404, malformed) are `unknown`, never thrown.
 * `DISABLE_UPDATE_CHECK=true` returns `disabled` without any request.
 */
export async function getAppUpdateInfo(options?: {
  fetch?: typeof fetch
  now?: number
  current?: string
  env?: { DISABLE_UPDATE_CHECK?: string }
}): Promise<AppUpdateInfo> {
  const current = options?.current ?? APP_VERSION
  const now = options?.now ?? Date.now()
  if (!isUpdateCheckEnabled(options?.env)) {
    return disabledInfo(current, new Date(now))
  }

  const store = updateCheckStore()
  if (
    store.cache &&
    store.cache.value.current === current &&
    now - store.cache.at < UPDATE_CHECK_TTL_MS
  ) {
    return store.cache.value
  }
  if (store.inflight) return store.inflight

  const checkedAt = new Date(now)
  const fetcher = options?.fetch ?? globalThis.fetch
  store.inflight = (async () => {
    const [releaseInfo, advisories] = await Promise.all([
      fetchLatestFromGithub(fetcher, current, checkedAt),
      fetchAdvisories(fetcher),
    ])
    const value: AppUpdateInfo = {
      ...releaseInfo,
      advisories: advisoriesAffecting(advisories, current),
    }
    store.cache = { at: now, value }
    return value
  })().finally(() => {
    store.inflight = null
  })
  return store.inflight
}

/**
 * Force a fresh check, but only when the cached result is at least `minAgeMs`
 * old (default 60 s). Younger caches are returned as-is so the "Check now"
 * button cannot hammer GitHub. Disabled checks never clear the cache.
 */
export type RefreshAppUpdateInfoOptions = NonNullable<
  Parameters<typeof getAppUpdateInfo>[0]
> & { minAgeMs?: number }

export async function refreshAppUpdateInfo(
  options?: RefreshAppUpdateInfoOptions
): Promise<AppUpdateInfo> {
  const { minAgeMs = UPDATE_REFRESH_MIN_AGE_MS, ...fetchOptions } = options ?? {}
  const now = fetchOptions.now ?? Date.now()
  const current = fetchOptions.current ?? APP_VERSION
  const store = updateCheckStore()
  if (
    isUpdateCheckEnabled(fetchOptions.env) &&
    store.cache &&
    store.cache.value.current === current &&
    now - store.cache.at >= minAgeMs
  ) {
    store.cache = null
  }
  return getAppUpdateInfo(fetchOptions)
}

/**
 * Cached update info without ever starting a fetch. Null until a check has
 * finished in this process (metrics, cheap reads).
 */
export function peekAppUpdateInfo(): AppUpdateInfo | null {
  return updateCheckStore().cache?.value ?? null
}
