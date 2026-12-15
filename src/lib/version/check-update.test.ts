import { describe, expect, mock, test } from 'bun:test'
import {
  clearUpdateCheckCache,
  getAppUpdateInfo,
  GITHUB_RELEASES_LATEST_URL,
  isUpdateCheckEnabled,
  peekAppUpdateInfo,
  refreshAppUpdateInfo,
  UPDATE_CHECK_TTL_MS,
  UPDATE_REFRESH_MIN_AGE_MS,
  updateFromGithubRelease,
} from './check-update'
import { SECURITY_ADVISORIES_URL } from './advisories'

const RELEASE = {
  tag_name: 'v0.8.1',
  html_url: 'https://github.com/Ceneka/lazybackup/releases/tag/v0.8.1',
  prerelease: false,
}

const FEED = {
  advisories: [
    {
      id: 'LB-2026-001',
      severity: 'high',
      summary: 'Restore path escapes the destination root',
      affected: '<0.8.1',
      fixed: '0.8.1',
      url: 'https://github.com/Ceneka/lazybackup/security/advisories/GHSA-xxxx',
    },
    {
      id: 'LB-2026-002',
      severity: 'low',
      summary: 'Future issue',
      affected: '<0.7.0',
      fixed: '0.8.1',
      url: 'https://example.com/advisory',
    },
  ],
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('isUpdateCheckEnabled', () => {
  test('is off only for explicit truthy DISABLE_UPDATE_CHECK values', () => {
    expect(isUpdateCheckEnabled({})).toBe(true)
    expect(isUpdateCheckEnabled({ DISABLE_UPDATE_CHECK: '0' })).toBe(true)
    expect(isUpdateCheckEnabled({ DISABLE_UPDATE_CHECK: 'false' })).toBe(true)
    expect(isUpdateCheckEnabled({ DISABLE_UPDATE_CHECK: 'true' })).toBe(false)
    expect(isUpdateCheckEnabled({ DISABLE_UPDATE_CHECK: ' TRUE ' })).toBe(false)
    expect(isUpdateCheckEnabled({ DISABLE_UPDATE_CHECK: '1' })).toBe(false)
  })
})

describe('updateFromGithubRelease', () => {
  test('v0.8.1 vs 0.8.0 is an update', () => {
    const info = updateFromGithubRelease(
      RELEASE,
      '0.8.0',
      new Date('2026-12-13T00:00:00.000Z')
    )
    expect(info.updateAvailable).toBe(true)
    expect(info.latest).toBe('0.8.1')
    expect(info.status).toBe('ok')
    expect(info.advisories).toEqual([])
    expect(info.htmlUrl).toContain('/releases/tag/v0.8.1')
  })

  test('equal tag is not an update', () => {
    const info = updateFromGithubRelease(
      { tag_name: 'v0.8.1', html_url: 'https://example.com/r', prerelease: false },
      '0.8.1'
    )
    expect(info.updateAvailable).toBe(false)
    expect(info.latest).toBe('0.8.1')
    expect(info.status).toBe('ok')
  })

  test('malformed or pre-release payload is unknown, never throws', () => {
    expect(() => updateFromGithubRelease(null, '0.8.1')).not.toThrow()
    expect(updateFromGithubRelease(null, '0.8.1').updateAvailable).toBe(false)
    expect(updateFromGithubRelease({ tag_name: 'lazybro' }, '0.8.1').status).toBe(
      'unknown'
    )
    expect(
      updateFromGithubRelease(
        { tag_name: 'v0.9.0-rc.1', html_url: 'https://x', prerelease: false },
        '0.8.1'
      ).updateAvailable
    ).toBe(false)
    expect(
      updateFromGithubRelease(
        { tag_name: 'v0.9.0', html_url: 'https://x', prerelease: true },
        '0.8.1'
      ).status
    ).toBe('unknown')
  })
})

describe('getAppUpdateInfo', () => {
  test('fetches release and feed, keeps only affecting advisories, caches both', async () => {
    clearUpdateCheckCache()
    const fetchOk = mock(async (url: string | URL, init?: RequestInit) => {
      const target = String(url)
      expect(new Headers(init?.headers).get('User-Agent')).toContain('LazyBackup/')
      if (target === GITHUB_RELEASES_LATEST_URL) return jsonResponse(RELEASE)
      if (target === SECURITY_ADVISORIES_URL) return jsonResponse(FEED)
      throw new Error(`unexpected url ${target}`)
    })

    const first = await getAppUpdateInfo({
      fetch: fetchOk as typeof fetch,
      now: 1_000,
      current: '0.8.0',
    })
    expect(first.updateAvailable).toBe(true)
    expect(first.advisories.map((a) => a.id)).toEqual(['LB-2026-001'])
    expect(first.advisories[0].severity).toBe('high')
    expect(peekAppUpdateInfo()?.latest).toBe('0.8.1')

    // One release + one feed request; the TTL hit makes no request at all.
    expect(fetchOk).toHaveBeenCalledTimes(2)
    const second = await getAppUpdateInfo({
      fetch: fetchOk as typeof fetch,
      now: 1_000 + 60_000,
      current: '0.8.0',
    })
    expect(second.advisories).toHaveLength(1)
    expect(fetchOk).toHaveBeenCalledTimes(2)

    // Already-fixed versions see no advisory even when the release is current.
    const fetchFixed = mock(async (url: string | URL) =>
      String(url) === GITHUB_RELEASES_LATEST_URL
        ? jsonResponse(RELEASE)
        : jsonResponse(FEED)
    )
    const afterTtl = await getAppUpdateInfo({
      fetch: fetchFixed as typeof fetch,
      now: 1_000 + UPDATE_CHECK_TTL_MS + 1,
      current: '0.8.1',
    })
    expect(afterTtl.updateAvailable).toBe(false)
    expect(afterTtl.advisories).toEqual([])
    expect(fetchFixed).toHaveBeenCalledTimes(2)
  })

  test('a broken feed leaves the release check working', async () => {
    clearUpdateCheckCache()
    const fetchFeedError = mock(async (url: string | URL) =>
      String(url) === GITHUB_RELEASES_LATEST_URL
        ? jsonResponse(RELEASE)
        : new Response('not json at all', { status: 200 })
    )
    const info = await getAppUpdateInfo({
      fetch: fetchFeedError as typeof fetch,
      now: Date.now(),
      current: '0.8.0',
    })
    expect(info.status).toBe('ok')
    expect(info.updateAvailable).toBe(true)
    expect(info.advisories).toEqual([])
  })

  test('offline fetch is unknown and does not throw', async () => {
    clearUpdateCheckCache()
    const fetchFail = mock(async () => {
      throw new Error('network down')
    })
    const info = await getAppUpdateInfo({
      fetch: fetchFail as typeof fetch,
      now: Date.now(),
      current: '0.8.0',
    })
    expect(info.status).toBe('unknown')
    expect(info.updateAvailable).toBe(false)
    expect(info.advisories).toEqual([])
  })

  test('DISABLE_UPDATE_CHECK makes no request at all', async () => {
    clearUpdateCheckCache()
    const fetchSpy = mock(async () => jsonResponse(RELEASE))
    const info = await getAppUpdateInfo({
      fetch: fetchSpy as typeof fetch,
      now: Date.now(),
      current: '0.8.0',
      env: { DISABLE_UPDATE_CHECK: 'true' },
    })
    expect(info.status).toBe('disabled')
    expect(info.updateAvailable).toBe(false)
    expect(info.advisories).toEqual([])
    expect(fetchSpy).toHaveBeenCalledTimes(0)
    expect(peekAppUpdateInfo()).toBeNull()
  })

  test('peek is null until a check has run (metrics never fetch)', () => {
    clearUpdateCheckCache()
    expect(peekAppUpdateInfo()).toBeNull()
  })
})

describe('refreshAppUpdateInfo', () => {
  test('re-checks only when the cached result is old enough', async () => {
    clearUpdateCheckCache()
    let releaseCalls = 0
    const fetcher = mock(async (url: string | URL) => {
      if (String(url) === GITHUB_RELEASES_LATEST_URL) {
        releaseCalls++
        return jsonResponse({
          ...RELEASE,
          tag_name: releaseCalls === 1 ? 'v0.8.1' : 'v0.9.0',
          html_url: `https://github.com/Ceneka/lazybackup/releases/tag/v0.${releaseCalls === 1 ? '8.1' : '9.0'}`,
        })
      }
      return jsonResponse(FEED)
    })

    const first = await getAppUpdateInfo({
      fetch: fetcher as typeof fetch,
      now: 1_000,
      current: '0.8.0',
    })
    expect(first.latest).toBe('0.8.1')
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Still inside the refresh window: cached result, no new request.
    const tooSoon = await refreshAppUpdateInfo({
      fetch: fetcher as typeof fetch,
      now: 1_000 + UPDATE_REFRESH_MIN_AGE_MS - 1,
      current: '0.8.0',
    })
    expect(tooSoon.latest).toBe('0.8.1')
    expect(fetcher).toHaveBeenCalledTimes(2)

    // Old enough: cache is cleared and both endpoints are fetched again.
    const refreshed = await refreshAppUpdateInfo({
      fetch: fetcher as typeof fetch,
      now: 1_000 + UPDATE_REFRESH_MIN_AGE_MS,
      current: '0.8.0',
    })
    expect(refreshed.latest).toBe('0.9.0')
    expect(refreshed.updateAvailable).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(4)
  })
})
