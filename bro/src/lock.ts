import fs from 'node:fs'
import path from 'node:path'
import {
  isPortInUse,
  portOfUrl,
  probeRunningLazyBro,
  type RunningLazyBro,
} from './listen'

/**
 * One LazyBro per data dir. The lock file records the holder's pid and, once it
 * listens, its URL. A clean exit removes it; a crash leaves it behind and the next
 * start judges it (see judgeExistingLock).
 */
export const LOCK_FILE_NAME = 'lazybro.lock'
/** How long a holder with no URL yet may still be starting before it counts as stuck. */
export const STARTUP_WAIT_MS = 3000
const RETRY_MS = 200
const MAX_ATTEMPTS = 5

export type LockInfo = { pid: number; url: string | null; startedAt: string }

export function lockFilePath(dataDir: string): string {
  return path.join(dataDir, LOCK_FILE_NAME)
}

/** The lock's JSON, or null when the text is not a lock (empty, half-written, corrupt). */
export function parseLockInfo(text: string): LockInfo | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const pid = record.pid
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return null
  if (typeof record.startedAt !== 'string') return null
  return {
    pid,
    url: typeof record.url === 'string' ? record.url : null,
    startedAt: record.startedAt,
  }
}

export function formatLockInfo(info: LockInfo): string {
  return `${JSON.stringify(info)}\n`
}

/**
 * True while the pid exists. EPERM means it exists but belongs to someone else,
 * which still counts as alive: we must not take over its data dir.
 */
export function isPidAlive(
  pid: number,
  kill: (pid: number, signal: 0) => void = (target, signal) => process.kill(target, signal)
): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function lockedMessage(pid: number, dataDir: string): string {
  return `Another LazyBro (pid ${pid}) is using ${dataDir} but not responding; end it in Task Manager / Activity Monitor`
}

export type LockHandle = {
  readonly pid: number
  /** Publishes the URL once the server listens. */
  setUrl(url: string): void
  /** Removes the lock file if it is still ours. Safe to call more than once. */
  release(): void
}

export type LockOutcome =
  | { kind: 'acquired'; handle: LockHandle }
  | { kind: 'running'; running: RunningLazyBro }
  | { kind: 'locked'; pid: number }

export type LockDeps = {
  pid: number
  isAlive: (pid: number) => boolean
  probe: (baseUrl: string) => Promise<RunningLazyBro | null>
  portOpen: (baseUrl: string) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  startupWaitMs: number
  now: () => Date
  log: (message: string) => void
}

function defaultLockDeps(): LockDeps {
  return {
    pid: process.pid,
    isAlive: (pid) => isPidAlive(pid),
    probe: (baseUrl) => probeRunningLazyBro(baseUrl),
    portOpen: async (baseUrl) => {
      const port = portOfUrl(baseUrl)
      return port === null ? false : isPortInUse(port)
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    startupWaitMs: STARTUP_WAIT_MS,
    now: () => new Date(),
    log: (message) => console.log(message),
  }
}

type Snapshot = { raw: string; info: LockInfo | null }

function readSnapshot(file: string): Snapshot | null {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return { raw, info: parseLockInfo(raw) }
  } catch {
    return null
  }
}

/** Creates the lock with `wx`, so only one creator can win. False when it already exists. */
function createLockFile(file: string, info: LockInfo): boolean {
  let fd: number
  try {
    fd = fs.openSync(file, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    fs.writeSync(fd, formatLockInfo(info))
  } finally {
    fs.closeSync(fd)
  }
  return true
}

/** Rewrites the lock through a temp file so a reader never sees a half-written lock. */
function writeLockFileAtomic(file: string, info: LockInfo): void {
  const tmp = `${file}.${info.pid}.tmp`
  fs.writeFileSync(tmp, formatLockInfo(info), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** Removes the lock only if it still holds the content we judged stale. */
function removeLockIfUnchanged(file: string, raw: string): void {
  if (readSnapshot(file)?.raw !== raw) return
  fs.rmSync(file, { force: true })
}

function makeLockHandle(file: string, initial: LockInfo, deps: LockDeps): LockHandle {
  let current = initial
  let released = false
  return {
    pid: initial.pid,
    setUrl(url) {
      if (released) return
      current = { ...current, url }
      try {
        writeLockFileAtomic(file, current)
      } catch (error) {
        deps.log(`[lazybro] could not record the URL in ${file}: ${String(error)}`)
      }
    },
    release() {
      if (released) return
      released = true
      try {
        if (readSnapshot(file)?.info?.pid === initial.pid) fs.rmSync(file, { force: true })
      } catch {
        /* the next start sees a dead pid and recovers */
      }
    },
  }
}

type Verdict =
  | Exclude<LockOutcome, { kind: 'acquired' }>
  | { kind: 'stale'; reason: string; raw: string }
  | { kind: 'gone' }

/**
 * Decides what an existing lock means. A live LazyBro that answers is "running".
 * A dead pid, or a URL where nothing listens any more, is stale. A live pid that
 * does not answer (hung, or still starting with no URL) is "locked": never take
 * over a data dir another process may still be writing.
 */
async function judgeExistingLock(file: string, deps: LockDeps): Promise<Verdict> {
  const first = readSnapshot(file)
  if (!first) return { kind: 'gone' }
  let current: Snapshot = first
  if (!current.info) {
    // A holder may be between creating the file and writing it.
    await deps.sleep(RETRY_MS * 2)
    const again = readSnapshot(file)
    if (!again) return { kind: 'gone' }
    current = again
    if (!current.info) {
      return { kind: 'stale', reason: 'the lock file is unreadable', raw: current.raw }
    }
  }
  let raw = current.raw
  let info: LockInfo = current.info
  const stale = (reason: string): Verdict => ({ kind: 'stale', reason, raw })

  if (!deps.isAlive(info.pid)) return stale(`pid ${info.pid} is not running`)

  for (let waited = 0; !info.url && waited < deps.startupWaitMs; waited += RETRY_MS) {
    await deps.sleep(RETRY_MS)
    const next = readSnapshot(file)
    if (!next) return { kind: 'gone' }
    if (next.info) {
      raw = next.raw
      info = next.info
    }
  }
  if (!deps.isAlive(info.pid)) return stale(`pid ${info.pid} exited while starting`)

  if (info.url) {
    const running = await deps.probe(info.url)
    if (running) return { kind: 'running', running }
    if (!(await deps.portOpen(info.url))) {
      return stale(`nothing is listening at ${info.url}`)
    }
  }
  return { kind: 'locked', pid: info.pid }
}

/**
 * Takes the data dir's lock before the database is opened. The outcome says
 * whether to serve, attach to a LazyBro that already runs here, or stop because
 * another process holds the dir and does not answer.
 */
export async function acquireDataDirLock(
  dataDir: string,
  overrides: Partial<LockDeps> = {}
): Promise<LockOutcome> {
  const deps: LockDeps = { ...defaultLockDeps(), ...overrides }
  const file = lockFilePath(dataDir)
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const mine: LockInfo = { pid: deps.pid, url: null, startedAt: deps.now().toISOString() }
    if (createLockFile(file, mine)) {
      return { kind: 'acquired', handle: makeLockHandle(file, mine, deps) }
    }
    const verdict = await judgeExistingLock(file, deps)
    if (verdict.kind === 'running' || verdict.kind === 'locked') return verdict
    if (verdict.kind === 'stale') {
      deps.log(`[lazybro] removing stale lock at ${file}: ${verdict.reason}`)
      removeLockIfUnchanged(file, verdict.raw)
    }
  }
  throw new Error(`Could not take the LazyBro lock at ${file}`)
}

/**
 * Releases the lock on every exit we can observe. SIGINT and SIGTERM exit 0, so
 * the desktop shell does not read a Ctrl-C or a service stop as a crash.
 */
export function releaseLockOnExit(handle: LockHandle): void {
  process.once('exit', () => handle.release())
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => process.exit(0))
  }
}
