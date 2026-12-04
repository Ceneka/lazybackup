import net from 'node:net'

export function alreadyRunningMessage(port: number): string {
  return `LazyBro is already running at http://127.0.0.1:${port}`
}

/** The port answers, but nothing verifies as LazyBro: another program, or a LazyBro that hangs. */
export function portInUseMessage(port: number): string {
  return `Port ${port} is in use by another program (or a LazyBro that is not responding); close it and start LazyBro again`
}

/** Loopback base URL LazyBro listens on. */
export function loopbackUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

/** The TCP port of an http URL, or null when it has none. */
export function portOfUrl(url: string): number | null {
  try {
    const port = Number(new URL(url).port)
    return Number.isSafeInteger(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

/**
 * Desktop mode moves to a free port when its default port is busy, so a second
 * data dir can run beside the first. An explicit LAZYBRO_PORT is a pin: it never moves.
 */
export function mayUseAnyFreePort(
  desktop: boolean,
  env: { LAZYBRO_PORT?: string } = { LAZYBRO_PORT: process.env.LAZYBRO_PORT }
): boolean {
  return desktop && !env.LAZYBRO_PORT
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

export type RunningLazyBro = { url: string; token: string }

/**
 * The LazyBro already serving at this base URL (its URL and the token it embeds),
 * or null when the address is taken by something else (or nothing answers in time).
 * Verifies the page marker and then /api/health with the token the page carries.
 */
export async function probeRunningLazyBro(
  baseUrl: string,
  timeoutMs = 2000
): Promise<RunningLazyBro | null> {
  const base = baseUrl.replace(/\/+$/, '')
  try {
    const page = await fetch(`${base}/`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!page.ok) return null
    const match = EMBEDDED_TOKEN_PATTERN.exec(await page.text())
    if (!match) return null
    const token = match[1]
    const health = await fetch(`${base}/api/health`, {
      headers: { 'X-LazyBro-Token': token },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!health.ok) return null
    const body = (await health.json().catch(() => null)) as { ok?: unknown } | null
    return body?.ok === true ? { url: base, token } : null
  } catch {
    return null
  }
}

/** Base URL of a verified LazyBro at this address, or null. See probeRunningLazyBro. */
export async function findRunningLazyBro(baseUrl: string, timeoutMs = 2000): Promise<string | null> {
  return (await probeRunningLazyBro(baseUrl, timeoutMs))?.url ?? null
}
