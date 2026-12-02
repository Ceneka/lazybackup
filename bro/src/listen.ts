import net from 'node:net'

export function alreadyRunningMessage(port: number): string {
  return `LazyBro is already running at http://127.0.0.1:${port}`
}

/** True if something is accepting connections on host:port. */
export function isPortInUse(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    socket.once('connect', () => {
      socket.end()
      resolve(true)
    })
    socket.once('error', () => {
      resolve(false)
    })
  })
}

export function isAddressInUseError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const e = error as { code?: string; message?: string }
  if (e.code === 'EADDRINUSE') return true
  return /EADDRINUSE|address already in use|already in use/i.test(e.message ?? '')
}

// The UI page embeds the instance's local API token (see injectLocalApiToken in control.ts).
const EMBEDDED_TOKEN_PATTERN = /const localApiToken = "([A-Za-z0-9_-]{32,})";/

/**
 * Base URL of a LazyBro already serving on this port, or null when the port is
 * taken by something else (or nothing answers in time). Verifies the page marker
 * and then /api/health with the token the page carries.
 */
export async function findRunningLazyBro(
  port: number,
  host = '127.0.0.1',
  timeoutMs = 2000
): Promise<string | null> {
  const base = `http://${host}:${port}`
  try {
    const page = await fetch(`${base}/`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!page.ok) return null
    const match = EMBEDDED_TOKEN_PATTERN.exec(await page.text())
    if (!match) return null
    const health = await fetch(`${base}/api/health`, {
      headers: { 'X-LazyBro-Token': match[1] },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!health.ok) return null
    const body = (await health.json().catch(() => null)) as { ok?: unknown } | null
    return body?.ok === true ? base : null
  } catch {
    return null
  }
}
