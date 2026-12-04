import { describe, expect, test } from 'bun:test'
import net from 'node:net'
import {
  alreadyRunningMessage,
  findRunningLazyBro,
  isAddressInUseError,
  isPortInUse,
  loopbackUrl,
  mayUseAnyFreePort,
  portInUseMessage,
  portOfUrl,
  probeRunningLazyBro,
} from './listen'

describe('listen helpers', () => {
  test('already-running message points at localhost UI', () => {
    expect(alreadyRunningMessage(3789)).toBe(
      'LazyBro is already running at http://127.0.0.1:3789'
    )
  })

  test('port-in-use message is distinct from already-running and names the port', () => {
    const message = portInUseMessage(3789)
    expect(message).toBe(
      'Port 3789 is in use by another program (or a LazyBro that is not responding); close it and start LazyBro again'
    )
    expect(message).not.toBe(alreadyRunningMessage(3789))
    expect(message).not.toContain('already running')
  })

  test('isAddressInUseError matches EADDRINUSE', () => {
    expect(isAddressInUseError({ code: 'EADDRINUSE' })).toBe(true)
    expect(isAddressInUseError(new Error('listen EADDRINUSE: address already in use'))).toBe(
      true
    )
    expect(isAddressInUseError(new Error('nope'))).toBe(false)
  })

  test('isPortInUse detects a bound port', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address')
    try {
      expect(await isPortInUse(addr.port)).toBe(true)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
    }
    expect(await isPortInUse(addr.port)).toBe(false)
  })
})

describe('url and port helpers', () => {
  test('loopbackUrl is the 127.0.0.1 base URL', () => {
    expect(loopbackUrl(3789)).toBe('http://127.0.0.1:3789')
  })

  test('portOfUrl reads the port of an http URL, or null', () => {
    expect(portOfUrl('http://127.0.0.1:3789')).toBe(3789)
    expect(portOfUrl('http://127.0.0.1:3789/')).toBe(3789)
    expect(portOfUrl('http://127.0.0.1')).toBeNull()
    expect(portOfUrl('http://127.0.0.1:0')).toBeNull()
    expect(portOfUrl('not a url')).toBeNull()
  })

  test('only desktop mode without a pinned LAZYBRO_PORT may move to another port', () => {
    expect(mayUseAnyFreePort(true, {})).toBe(true)
    expect(mayUseAnyFreePort(true, { LAZYBRO_PORT: '' })).toBe(true)
    expect(mayUseAnyFreePort(true, { LAZYBRO_PORT: '3789' })).toBe(false)
    expect(mayUseAnyFreePort(false, {})).toBe(false)
  })
})

describe('findRunningLazyBro', () => {
  const token = 'b'.repeat(43)

  test('recognises a LazyBro page and its authenticated health check', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/') {
          return new Response(`<script>\n      const localApiToken = "${token}";\n</script>`, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        if (path === '/api/health' && req.headers.get('x-lazybro-token') === token) {
          return Response.json({ ok: true })
        }
        return new Response('Unauthorized', { status: 401 })
      },
    })
    const port = server.port
    if (!port) throw new Error('expected a bound port')
    try {
      expect(await findRunningLazyBro(loopbackUrl(port))).toBe(`http://127.0.0.1:${port}`)
    } finally {
      server.stop(true)
    }
  })

  test('probe returns the verified URL and the token the page embeds', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/') {
          return new Response(`<script>\n      const localApiToken = "${token}";\n</script>`, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        if (path === '/api/health' && req.headers.get('x-lazybro-token') === token) {
          return Response.json({ ok: true })
        }
        return new Response('Unauthorized', { status: 401 })
      },
    })
    const port = server.port
    if (!port) throw new Error('expected a bound port')
    try {
      expect(await probeRunningLazyBro(loopbackUrl(port))).toEqual({
        url: `http://127.0.0.1:${port}`,
        token,
      })
    } finally {
      server.stop(true)
    }
  })

  test('probe returns null when the page has a token but health rejects it', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/') {
          return new Response(`<script>const localApiToken = "${token}";</script>`)
        }
        return new Response('Unauthorized', { status: 401 })
      },
    })
    const port = server.port
    if (!port) throw new Error('expected a bound port')
    try {
      expect(await probeRunningLazyBro(loopbackUrl(port))).toBeNull()
    } finally {
      server.stop(true)
    }
  })

  test('ignores some other web app on the port', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('<html><body>Someone else</body></html>', { headers: { 'Content-Type': 'text/html' } }),
    })
    const port = server.port
    if (!port) throw new Error('expected a bound port')
    try {
      expect(await findRunningLazyBro(loopbackUrl(port))).toBeNull()
    } finally {
      server.stop(true)
    }
  })

  test('returns null when nothing listens', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address')
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    )
    expect(await findRunningLazyBro(loopbackUrl(addr.port))).toBeNull()
  })
})
