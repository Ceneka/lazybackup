import { describe, expect, test } from 'bun:test'
import {
  desktopNonce,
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

describe('desktopNonce', () => {
  test('echoes the shell nonce, or an empty string when none was passed', () => {
    expect(desktopNonce({ LAZYBRO_DESKTOP_NONCE: 'n-123' })).toBe('n-123')
    expect(desktopNonce({})).toBe('')
  })
})

describe('desktopProtocolLine', () => {
  test('prefixes one single-line JSON object with the nonce and ends with a newline', () => {
    const event: DesktopEvent = { event: 'ready', url: 'http://127.0.0.1:3789', token }
    const line = desktopProtocolLine(event, 'n-1')
    expect(line).toBe(
      `LAZYBRO_DESKTOP {"event":"ready","url":"http://127.0.0.1:3789","token":"${token}","nonce":"n-1"}\n`
    )
    expect(line.endsWith('\n')).toBe(true)
    expect(line.slice(0, -1).includes('\n')).toBe(false)
    expect(JSON.parse(line.slice('LAZYBRO_DESKTOP '.length))).toEqual({ ...event, nonce: 'n-1' })
  })

  test('every event carries the nonce, even an empty one', () => {
    expect(desktopProtocolLine({ event: 'port-in-use', port: 3789 }, '')).toBe(
      'LAZYBRO_DESKTOP {"event":"port-in-use","port":3789,"nonce":""}\n'
    )
    expect(desktopProtocolLine({ event: 'locked', pid: 4321 }, 'x')).toBe(
      'LAZYBRO_DESKTOP {"event":"locked","pid":4321,"nonce":"x"}\n'
    )
  })

  test('already-running carries the URL and token', () => {
    const event: DesktopEvent = { event: 'already-running', url: 'http://127.0.0.1:3789', token }
    expect(desktopProtocolLine(event, '')).toBe(
      `LAZYBRO_DESKTOP {"event":"already-running","url":"http://127.0.0.1:3789","token":"${token}","nonce":""}\n`
    )
  })

  test('keeps a value with newlines or quotes on one line', () => {
    const line = desktopProtocolLine(
      { event: 'ready', url: 'http://127.0.0.1:1', token: 'x"\ny' },
      'n"\n'
    )
    expect(line.indexOf('\n')).toBe(line.length - 1)
    const parsed = JSON.parse(line.slice('LAZYBRO_DESKTOP '.length))
    expect(parsed.token).toBe('x"\ny')
    expect(parsed.nonce).toBe('n"\n')
  })
})

describe('writeDesktopEvent', () => {
  test('writes the line through the sink and resolves after the write callback', async () => {
    const written: string[] = []
    await writeDesktopEvent(
      { event: 'port-in-use', port: 1 },
      {
        write(chunk, callback) {
          written.push(chunk)
          callback?.(null)
          return true
        },
      },
      'nonce-7'
    )
    expect(written).toEqual(['LAZYBRO_DESKTOP {"event":"port-in-use","port":1,"nonce":"nonce-7"}\n'])
  })

  test('resolves instead of throwing when the sink fails', async () => {
    await writeDesktopEvent({ event: 'port-in-use', port: 1 }, {
      write() {
        throw new Error('EPIPE')
      },
    })
  })
})
