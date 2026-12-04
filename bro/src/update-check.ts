/**
 * Agent-side update check. The desktop app's updater manifest lives on the
 * `lazybro` release; we only read its top-level "version". Failures are silent and
 * keep the last good answer, so an offline machine shows no error.
 */

export const UPDATE_MANIFEST_URL =
  'https://github.com/Ceneka/lazybackup/releases/download/lazybro/latest.json'
export const UPDATE_DOWNLOAD_URL = 'https://github.com/Ceneka/lazybackup/releases/tag/lazybro'
export const UPDATE_FIRST_CHECK_MS = 30_000
export const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const UPDATE_TIMEOUT_MS = 10_000
export const UPDATE_MAX_BYTES = 64 * 1024

export type UpdateStatus = {
  current: string
  latest: string | null
  available: boolean
  checkedAt: string | null
  downloadUrl: string
}

type ParsedVersion = { core: [number, number, number]; pre: string[] }

const VERSION_PATTERN =
  /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/i

export function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(raw.trim())
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    pre: match[4] ? match[4].split('.') : [],
  }
}

/** "v0.6.0" → "0.6.0". Unparseable input is returned trimmed, unchanged otherwise. */
export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

const NUMERIC = /^\d+$/

function comparePreRelease(a: string[], b: string[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNum = NUMERIC.test(x)
    const yNum = NUMERIC.test(y)
    if (xNum && yNum) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    } else if (xNum !== yNum) {
      return xNum ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

/**
 * Semver precedence: -1, 0 or 1 for a relative to b. `v` prefixes are ignored and a
 * pre-release sorts before its release. Null when either side is not a version.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  return comparePreRelease(left.pre, right.pre) as -1 | 0 | 1
}

/** True only when `latest` is a strictly newer version than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  return compareVersions(latest, current) === 1
}

/** The version in a Tauri updater manifest body, or null when it has none. */
export function parseManifestVersion(text: string): string | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const version = (data as { version?: unknown }).version
  if (typeof version !== 'string' || !parseVersion(version)) return null
  return normalizeVersion(version)
}

/** Reads a response body as text, or null when it is larger than maxBytes. */
export async function readCappedText(response: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) return null
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

/** The latest version on the manifest, or null on any failure (network, status, size, body). */
export async function fetchLatestVersion(
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
  url: string = UPDATE_MANIFEST_URL
): Promise<string | null> {
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'LazyBro' },
      redirect: 'follow',
      signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const text = await readCappedText(response, UPDATE_MAX_BYTES)
    return text === null ? null : parseManifestVersion(text)
  } catch {
    return null
  }
}

/** LAZYBRO_UPDATE_CHECK=0 turns the check off; anything else leaves it on. */
export function isUpdateCheckEnabled(env: { LAZYBRO_UPDATE_CHECK?: string } = {
  LAZYBRO_UPDATE_CHECK: process.env.LAZYBRO_UPDATE_CHECK,
}): boolean {
  return env.LAZYBRO_UPDATE_CHECK !== '0'
}

export type UpdateCheckerOptions = {
  current: string
  enabled: boolean
  fetchLatest: () => Promise<string | null>
  now?: () => Date
  firstCheckMs?: number
  intervalMs?: number
}

export type UpdateChecker = {
  /** Starts the timer: first check after firstCheckMs, then every intervalMs. No-op when disabled. */
  start(): void
  stop(): void
  /** Runs one check now; a failure keeps the last good answer. */
  checkNow(): Promise<void>
  status(): UpdateStatus
}

export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
  const now = options.now ?? (() => new Date())
  const firstCheckMs = options.firstCheckMs ?? UPDATE_FIRST_CHECK_MS
  const intervalMs = options.intervalMs ?? UPDATE_INTERVAL_MS
  let latest: string | null = null
  let checkedAt: string | null = null
  let firstTimer: ReturnType<typeof setTimeout> | null = null
  let interval: ReturnType<typeof setInterval> | null = null

  const checkNow = async (): Promise<void> => {
    if (!options.enabled) return
    const version = await options.fetchLatest().catch(() => null)
    if (version === null) return
    latest = normalizeVersion(version)
    checkedAt = now().toISOString()
  }

  return {
    start() {
      if (!options.enabled || firstTimer || interval) return
      firstTimer = setTimeout(() => {
        firstTimer = null
        void checkNow()
        interval = setInterval(() => void checkNow(), intervalMs)
        interval.unref?.()
      }, firstCheckMs)
      firstTimer.unref?.()
    },
    stop() {
      if (firstTimer) clearTimeout(firstTimer)
      if (interval) clearInterval(interval)
      firstTimer = null
      interval = null
    },
    checkNow,
    status() {
      return {
        current: options.current,
        latest,
        available: latest !== null && isNewerVersion(latest, options.current),
        checkedAt,
        downloadUrl: UPDATE_DOWNLOAD_URL,
      }
    },
  }
}
