/**
 * Desktop mode: the LazyBro tray app runs this agent as a sidecar with
 * LAZYBRO_DESKTOP=1. The shell reads one protocol line from stdout. The token in
 * that line is a secret: it goes to stdout only, never through console (which is
 * mirrored into lazybro.log).
 */

export const DESKTOP_ENV = 'LAZYBRO_DESKTOP'
export const DESKTOP_PROTOCOL_PREFIX = 'LAZYBRO_DESKTOP '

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

/** One line: the prefix, the event as single-line JSON, and a newline. */
export function desktopProtocolLine(event: DesktopEvent): string {
  return `${DESKTOP_PROTOCOL_PREFIX}${JSON.stringify(event)}\n`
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
  sink: LineSink = process.stdout
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    try {
      sink.write(desktopProtocolLine(event), done)
    } catch {
      done()
    }
  })
}
