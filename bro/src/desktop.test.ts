import { describe, expect, test } from 'bun:test'
import {
  desktopProtocolLine,
  isDesktopMode,
  writeDesktopEvent,
  type DesktopEvent,
} from './desktop'

const token = 'a'.repeat(43)

describe('isDesktopMode', () => {
  test('is on only for LAZYBRO_DESKTOP=1', () => {
    expect(isDesktopMode({ LAZYBRO_DESKTOP: '1' })).toBe(true)
    expect(isDesktopMode({ LAZYBRO_DESKTOP: '0' })).toBe(false)
    expect(isDesktopMode({ LAZYBRO_DESKTOP: 'true' })).toBe(false)
    expect(isDesktopMode({})).toBe(false)
  })
})

describe('desktopProtocolLine', () => {
  test('prefixes one single-line JSON object and ends with a newline', () => {
    const event: DesktopEvent = { event: 'ready', url: 'http://127.0.0.1:3789', token }
    const line = desktopProtocolLine(event)
    expect(line).toBe(
      `LAZYBRO_DESKTOP {"event":"ready","url":"http://127.0.0.1:3789","token":"${token}"}\n`
    )
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1).includes('\n')).toBe(false)
    expect(JSON.parse(line.slice('LAZYBRO_DESKTOP '.length))).toEqual(event)
  })

  test('already-running carries the URL and token', () => {
    const event: DesktopEvent = { event: 'already-running', url: 'http://127.0.0.1:3789', token }
    expect(desktopProtocolLine(event)).toBe(
      `LAZYBRO_DESKTOP {"event":"already-running","url":"http://127.0.0.1:3789","token":"${token}"}\n`
    )
  })

  test('port-in-use carries only the port', () => {
    expect(desktopProtocolLine({ event: 'port-in-use', port: 3789 })).toBe(
      'LAZYBRO_DESKTOP {"event":"port-in-use","port":3789}\n'
    )
  })

  test('locked carries only the pid of the process holding the data dir', () => {
    expect(desktopProtocolLine({ event: 'locked', pid: 4321 })).toBe(
      'LAZYBRO_DESKTOP {"event":"locked","pid":4321}\n'
    )
  })

  test('keeps a value with newlines or quotes on one line', () => {
    const line = desktopProtocolLine({
      event: 'ready',
      url: 'http://127.0.0.1:1',
      token: 'x"\ny',
    })
    expect(line.indexOf('\n')).toBe(line.length - 1)
    expect(JSON.parse(line.slice('LAZYBRO_DESKTOP '.length)).token).toBe('x"\ny')
  })
})

describe('writeDesktopEvent', () => {
  test('writes the line through the sink and resolves after the write callback', async () => {
    const written: string[] = []
    await writeDesktopEvent({ event: 'port-in-use', port: 1 }, {
      write(chunk, callback) {
        written.push(chunk)
        callback?.(null)
        return true
      },
    })
    expect(written).toEqual(['LAZYBRO_DESKTOP {"event":"port-in-use","port":1}\n'])
  })

  test('resolves instead of throwing when the sink fails', async () => {
    await writeDesktopEvent({ event: 'port-in-use', port: 1 }, {
      write() {
        throw new Error('EPIPE')
      },
    })
  })
})
