import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  acquireDataDirLock,
  formatLockInfo,
  isPidAlive,
  lockedMessage,
  lockFilePath,
  parseLockInfo,
  type LockDeps,
  type LockInfo,
} from './lock'

const token = 'c'.repeat(43)
const HOLDER_PID = 777
const MY_PID = 4242

let dataDir: string
let servers: Array<{ stop: (force?: boolean) => void }> = []

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lazybro-lock-'))
})

afterEach(() => {
  for (const server of servers) server.stop(true)
  servers = []
  fs.rmSync(dataDir, { recursive: true, force: true })
})

/** A LazyBro-looking server: the page marker and an authenticated health route. */
function startFakeLazyBro(): string {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const pathname = new URL(req.url).pathname
      if (pathname === '/') {
        return new Response(`<script>const localApiToken = "${token}";</script>`, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      if (pathname === '/api/health' && req.headers.get('x-lazybro-token') === token) {
        return Response.json({ ok: true })
      }
      return new Response('Unauthorized', { status: 401 })
    },
  })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}

/** Accepts TCP connections but never answers: a hung process holding its port. */
async function startHungListener(): Promise<string> {
  const server = net.createServer((socket) => socket.on('error', () => {}))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected tcp address')
  servers.push({ stop: () => server.close() })
  return `http://127.0.0.1:${addr.port}`
}

/** A URL whose port was just free: nothing listens there now. */
async function closedUrl(): Promise<string> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected tcp address')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return `http://127.0.0.1:${addr.port}`
}

function writeHolder(info: Partial<LockInfo> = {}): void {
  fs.writeFileSync(
    lockFilePath(dataDir),
    formatLockInfo({
      pid: HOLDER_PID,
      url: null,
      startedAt: '2026-12-04T10:00:00.000Z',
      ...info,
    })
  )
}

const quiet = (overrides: Partial<LockDeps> = {}): Partial<LockDeps> => ({
  pid: MY_PID,
  isAlive: () => true,
  startupWaitMs: 0,
  sleep: async () => {},
  log: () => {},
  ...overrides,
})

describe('lock file format', () => {
  test('parses a lock and keeps a null URL', () => {
    expect(
      parseLockInfo('{"pid":12,"url":"http://127.0.0.1:3789","startedAt":"2026-01-01T00:00:00.000Z"}\n')
    ).toEqual({ pid: 12, url: 'http://127.0.0.1:3789', startedAt: '2026-01-01T00:00:00.000Z' })
    expect(parseLockInfo('{"pid":12,"url":null,"startedAt":"x"}')?.url).toBeNull()
  })

  test('rejects text that is not a lock', () => {
    expect(parseLockInfo('')).toBeNull()
    expect(parseLockInfo('not json')).toBeNull()
    expect(parseLockInfo('[]')).toBeNull()
    expect(parseLockInfo('{"pid":0,"url":null,"startedAt":"x"}')).toBeNull()
    expect(parseLockInfo('{"pid":"12","url":null,"startedAt":"x"}')).toBeNull()
    expect(parseLockInfo('{"pid":12,"url":null}')).toBeNull()
  })

  test('the lock lives in the data dir', () => {
    expect(lockFilePath('/data/lazybro')).toBe(path.join('/data/lazybro', 'lazybro.lock'))
  })
})

describe('isPidAlive', () => {
  test('a signal-0 success means alive; ESRCH means gone; EPERM means alive', () => {
    expect(isPidAlive(12, () => {})).toBe(true)
    expect(
      isPidAlive(12, () => {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
      })
    ).toBe(false)
    expect(
      isPidAlive(12, () => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
      })
    ).toBe(true)
  })

  test('never treats a non-positive pid as alive', () => {
    expect(isPidAlive(0, () => {})).toBe(false)
    expect(isPidAlive(-1, () => {})).toBe(false)
  })

  test('the real process is alive', () => {
    expect(isPidAlive(process.pid)).toBe(true)
  })
})

describe('lockedMessage', () => {
  test('names the pid and the data dir and says how to end it', () => {
    expect(lockedMessage(99, '/data/lazybro')).toBe(
      'Another LazyBro (pid 99) is using /data/lazybro but not responding; end it in Task Manager / Activity Monitor'
    )
  })
})

describe('acquireDataDirLock', () => {
  test('takes a free data dir and writes the pid with no URL yet', async () => {
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome.kind).toBe('acquired')
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))).toMatchObject({
      pid: MY_PID,
      url: null,
    })
  })

  test('setUrl publishes the URL, and release removes the lock', async () => {
    const outcome = await acquireDataDirLock(dataDir, quiet())
    if (outcome.kind !== 'acquired') throw new Error('expected acquired')
    outcome.handle.setUrl('http://127.0.0.1:3790')
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))?.url).toBe(
      'http://127.0.0.1:3790'
    )
    outcome.handle.release()
    expect(fs.existsSync(lockFilePath(dataDir))).toBe(false)
  })

  test('release leaves a lock that another process now holds', async () => {
    const outcome = await acquireDataDirLock(dataDir, quiet())
    if (outcome.kind !== 'acquired') throw new Error('expected acquired')
    writeHolder({ pid: HOLDER_PID })
    outcome.handle.release()
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))?.pid).toBe(HOLDER_PID)
  })

  test('a live holder that answers as LazyBro means already running', async () => {
    const url = startFakeLazyBro()
    writeHolder({ url })
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome).toEqual({ kind: 'running', running: { url, token } })
    expect(fs.existsSync(lockFilePath(dataDir))).toBe(true)
  })

  test('a live holder that does not answer is locked, and the lock is kept', async () => {
    const url = await startHungListener()
    writeHolder({ url })
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome).toEqual({ kind: 'locked', pid: HOLDER_PID })
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))?.pid).toBe(HOLDER_PID)
  })

  test('a live holder that never publishes a URL is locked after the startup wait', async () => {
    writeHolder({ url: null })
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome).toEqual({ kind: 'locked', pid: HOLDER_PID })
  })

  test('waits for a starting holder to publish its URL, then sees it running', async () => {
    const url = startFakeLazyBro()
    writeHolder({ url: null })
    let polls = 0
    const outcome = await acquireDataDirLock(
      dataDir,
      quiet({
        startupWaitMs: 1000,
        sleep: async () => {
          polls += 1
          if (polls === 2) writeHolder({ url })
        },
      })
    )
    expect(outcome).toEqual({ kind: 'running', running: { url, token } })
    expect(polls).toBe(2)
  })

  test('a dead holder is stale: the lock is replaced and taken', async () => {
    writeHolder({ url: 'http://127.0.0.1:3790' })
    const logs: string[] = []
    const outcome = await acquireDataDirLock(
      dataDir,
      quiet({ isAlive: () => false, log: (m) => logs.push(m) })
    )
    expect(outcome.kind).toBe('acquired')
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))?.pid).toBe(MY_PID)
    expect(logs.join('\n')).toContain(`pid ${HOLDER_PID} is not running`)
  })

  test('a live pid with nothing listening at its URL is stale too', async () => {
    writeHolder({ url: await closedUrl() })
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome.kind).toBe('acquired')
  })

  test('an unreadable lock file is stale and replaced', async () => {
    fs.writeFileSync(lockFilePath(dataDir), 'garbage')
    const outcome = await acquireDataDirLock(dataDir, quiet())
    expect(outcome.kind).toBe('acquired')
    expect(parseLockInfo(fs.readFileSync(lockFilePath(dataDir), 'utf8'))?.pid).toBe(MY_PID)
  })
})
