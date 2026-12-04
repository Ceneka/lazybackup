/**
 * Desktop mode: the LazyBro tray app runs this agent as a sidecar with
 * LAZYBRO_DESKTOP=1. The shell reads one protocol line from stdout. The token in
 * that line is a secret: it goes to stdout only, never through console (which is
 * mirrored into lazybro.log). Every event echoes LAZYBRO_DESKTOP_NONCE, which the
 * shell set when it started us, so it can tell its own agent's lines apart.
 */

export const DESKTOP_ENV = 'LAZYBRO_DESKTOP'
export const DESKTOP_PROTOCOL_PREFIX = 'LAZYBRO_DESKTOP '
export const DESKTOP_NONCE_ENV = 'LAZYBRO_DESKTOP_NONCE'

export type DesktopEvent =
  | { event: 'ready'; url: string; token: string }
  | { event: 'already-running'; url: string; token: string }
  | { event: 'port-in-use'; port: number }
  | { event: 'locked'; pid: number }

export function isDesktopMode(
  env: { LAZYBRO_DESKTOP?: string } = { LAZYBRO_DESKTOP: process.env.LAZYBRO_DESKTOP }
): boolean {
  return env.LAZYBRO_DESKTOP === '1'
}

/** The shell's nonce for this run, or '' when none was passed. */
export function desktopNonce(
  env: { LAZYBRO_DESKTOP_NONCE?: string } = { LAZYBRO_DESKTOP_NONCE: process.env.LAZYBRO_DESKTOP_NONCE }
): string {
  return env.LAZYBRO_DESKTOP_NONCE ?? ''
}

/** One line: the prefix, the event (with its nonce) as single-line JSON, and a newline. */
export function desktopProtocolLine(event: DesktopEvent, nonce: string = desktopNonce()): string {
  return `${DESKTOP_PROTOCOL_PREFIX}${JSON.stringify({ ...event, nonce })}\n`
}

type LineSink = {
  write(chunk: string, callback?: (error?: Error | null) => void): unknown
}

/**
 * Writes the event and resolves once the stream has taken it, so callers can
 * exit right after. Never throws or hangs: a closed stdout must not crash the agent.
 */
export function writeDesktopEvent(
  event: DesktopEvent,
  sink: LineSink = process.stdout,
  nonce: string = desktopNonce()
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    try {
      sink.write(desktopProtocolLine(event, nonce), done)
    } catch {
      done()
    }
  })
}
