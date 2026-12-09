import { describe, expect, test } from 'bun:test'
import {
  compareVersions,
  createUpdateChecker,
  fetchLatestVersion,
  isNewerVersion,
  isUpdateCheckEnabled,
  normalizeVersion,
  parseManifestVersion,
  readCappedText,
  UPDATE_DOWNLOAD_URL,
  UPDATE_MANIFEST_URL,
} from './update-check'

describe('compareVersions', () => {
  test('orders major, minor and patch numerically', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1)
    expect(compareVersions('1.0.0', '0.99.99')).toBe(1)
    expect(compareVersions('0.5.2', '0.6.0')).toBe(-1)
    expect(compareVersions('0.5.2', '0.5.2')).toBe(0)
  })

  test('a leading v is ignored on either side', () => {
    expect(compareVersions('v0.6.0', '0.5.2')).toBe(1)
    expect(compareVersions('V0.6.0', 'v0.6.0')).toBe(0)
  })

  test('missing minor or patch counts as zero', () => {
    expect(compareVersions('1.2', '1.2.0')).toBe(0)
    expect(compareVersions('2', '1.9.9')).toBe(1)
  })

  test('a pre-release sorts before its release', () => {
    expect(compareVersions('0.6.0-beta.1', '0.6.0')).toBe(-1)
    expect(compareVersions('0.6.0', '0.6.0-rc.2')).toBe(1)
    expect(isNewerVersion('0.6.0-beta.1', '0.5.2')).toBe(true)
    expect(isNewerVersion('0.6.0-beta.1', '0.6.0')).toBe(false)
  })

  test('pre-release identifiers compare numerically, then lexically, then by length', () => {
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.11')).toBe(-1)
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBe(-1)
    expect(compareVersions('1.0.0-1', '1.0.0-alpha')).toBe(-1)
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
  })

  test('build metadata does not change precedence', () => {
    expect(compareVersions('0.6.0+build.7', '0.6.0')).toBe(0)
  })

  test('anything that is not a version compares as null', () => {
    expect(compareVersions('latest', '0.5.2')).toBeNull()
    expect(compareVersions('0.6.0', '')).toBeNull()
    expect(compareVersions('1.0.0-', '0.5.2')).toBeNull()
  })

  test('isNewerVersion is strict and false for unparseable input', () => {
    expect(isNewerVersion('0.5.2', '0.5.2')).toBe(false)
    expect(isNewerVersion('0.5.1', '0.5.2')).toBe(false)
    expect(isNewerVersion('garbage', '0.5.2')).toBe(false)
  })

  test('normalizeVersion strips a v prefix and whitespace', () => {
    expect(normalizeVersion(' v0.6.0 ')).toBe('0.6.0')
    expect(normalizeVersion('0.6.0')).toBe('0.6.0')
  })
})

describe('parseManifestVersion', () => {
  test('reads the top-level version, normalised', () => {
    expect(parseManifestVersion('{"version":"v0.6.0","notes":"x","platforms":{}}')).toBe('0.6.0')
    expect(parseManifestVersion('{"version":"0.6.0"}')).toBe('0.6.0')
  })

  test('returns null without a usable version', () => {
    expect(parseManifestVersion('not json')).toBeNull()
    expect(parseManifestVersion('[]')).toBeNull()
    expect(parseManifestVersion('{}')).toBeNull()
    expect(parseManifestVersion('{"version":7}')).toBeNull()
    expect(parseManifestVersion('{"version":"next"}')).toBeNull()
  })
})

describe('readCappedText', () => {
  test('returns the whole body under the cap', async () => {
    const response = new Response('hello')
    expect(await readCappedText(response, 100)).toBe('hello')
  })

  test('gives up on a body over the cap, even when no length is declared', async () => {
    const response = new Response('x'.repeat(200))
    expect(await readCappedText(response, 100)).toBeNull()
  })

  test('refuses a response whose declared length is over the cap', async () => {
    const response = new Response('small', { headers: { 'Content-Length': '5000' } })
    expect(await readCappedText(response, 100)).toBeNull()
  })
})

describe('fetchLatestVersion', () => {
  test('fetches the manifest URL and returns its version', async () => {
    const seen: string[] = []
    const version = await fetchLatestVersion(async (url) => {
      seen.push(url)
      return new Response(JSON.stringify({ version: 'v0.6.0' }))
    })
    expect(version).toBe('0.6.0')
    expect(seen).toEqual([UPDATE_MANIFEST_URL])
  })

  test('is silent (null) on network errors, HTTP errors and bad bodies', async () => {
    expect(
      await fetchLatestVersion(async () => {
        throw new Error('offline')
      })
    ).toBeNull()
    expect(await fetchLatestVersion(async () => new Response('nope', { status: 404 }))).toBeNull()
    expect(await fetchLatestVersion(async () => new Response('{"version":"x"}'))).toBeNull()
    expect(
      await fetchLatestVersion(async () => new Response('{"version":"0.6.0","pad":"' + 'x'.repeat(70_000) + '"}'))
    ).toBeNull()
  })
})

describe('isUpdateCheckEnabled', () => {
  test('is on unless LAZYBRO_UPDATE_CHECK is 0', () => {
    expect(isUpdateCheckEnabled({})).toBe(true)
    expect(isUpdateCheckEnabled({ LAZYBRO_UPDATE_CHECK: '1' })).toBe(true)
    expect(isUpdateCheckEnabled({ LAZYBRO_UPDATE_CHECK: '0' })).toBe(false)
  })
})

describe('createUpdateChecker', () => {
  test('reports nothing before a successful check, with the download link', () => {
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: true,
      fetchLatest: async () => '0.6.0',
    })
    expect(checker.status()).toEqual({
      current: '0.5.2',
      latest: null,
      available: false,
      checkedAt: null,
      downloadUrl: UPDATE_DOWNLOAD_URL,
    })
  })

  test('a successful check records the latest version and the time', async () => {
    const at = new Date('2026-12-04T12:00:00.000Z')
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: true,
      fetchLatest: async () => '0.6.0',
      now: () => at,
    })
    await checker.checkNow()
    expect(checker.status()).toMatchObject({
      latest: '0.6.0',
      available: true,
      checkedAt: '2026-12-04T12:00:00.000Z',
    })
  })

  test('availability is false when the latest is not newer', async () => {
    const checker = createUpdateChecker({
      current: '0.6.0',
      enabled: true,
      fetchLatest: async () => '0.6.0',
    })
    await checker.checkNow()
    expect(checker.status()).toMatchObject({ latest: '0.6.0', available: false })
  })

  test('a failed check keeps the last good answer', async () => {
    let answer: string | null = '0.6.0'
    let clock = 0
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: true,
      fetchLatest: async () => answer,
      now: () => new Date(Date.UTC(2026, 11, 4, 0, 0, clock)),
    })
    await checker.checkNow()
    clock = 30
    answer = null
    await checker.checkNow()
    expect(checker.status()).toMatchObject({
      latest: '0.6.0',
      checkedAt: '2026-12-04T00:00:00.000Z',
    })
  })

  test('a fetch that throws is swallowed', async () => {
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: true,
      fetchLatest: async () => {
        throw new Error('boom')
      },
    })
    await expect(checker.checkNow()).resolves.toBeUndefined()
    expect(checker.status().latest).toBeNull()
  })

  test('disabled checkers never fetch and never start a timer', async () => {
    let calls = 0
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: false,
      fetchLatest: async () => {
        calls += 1
        return '0.6.0'
      },
      firstCheckMs: 0,
    })
    checker.start()
    await checker.checkNow()
    await new Promise((resolve) => setTimeout(resolve, 20))
    checker.stop()
    expect(calls).toBe(0)
    expect(checker.status().latest).toBeNull()
  })

  test('start checks after the first delay, and stop cancels the timers', async () => {
    let calls = 0
    const checker = createUpdateChecker({
      current: '0.5.2',
      enabled: true,
      fetchLatest: async () => {
        calls += 1
        return '0.6.0'
      },
      firstCheckMs: 10,
      intervalMs: 1_000_000,
    })
    checker.start()
    checker.start()
    expect(calls).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 40))
    checker.stop()
    expect(calls).toBe(1)
    expect(checker.status().latest).toBe('0.6.0')
  })
})
