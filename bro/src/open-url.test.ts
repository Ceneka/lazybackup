import { describe, expect, test } from 'bun:test'
import { browserOpenCommand, openUrlInBrowser } from './open-url'

const url = 'http://127.0.0.1:3789'

describe('browserOpenCommand', () => {
  test('uses xdg-open on Linux', () => {
    expect(browserOpenCommand(url, 'linux')).toEqual(['xdg-open', url])
  })

  test('uses open on macOS', () => {
    expect(browserOpenCommand(url, 'darwin')).toEqual(['open', url])
  })

  test('uses cmd start with an empty title argument on Windows', () => {
    expect(browserOpenCommand(url, 'win32')).toEqual(['cmd', '/c', 'start', '', url])
  })

  test('returns null for platforms it does not know', () => {
    expect(browserOpenCommand(url, 'freebsd')).toBeNull()
  })
})

describe('openUrlInBrowser', () => {
  test('spawns the Windows opener hidden and without stdio', () => {
    const calls: { argv: string[]; options: Record<string, unknown> }[] = []
    const opened = openUrlInBrowser(url, {
      platform: 'win32',
      spawn: (argv, options) => {
        calls.push({ argv, options })
        return { exited: Promise.resolve(0) }
      },
    })
    expect(opened).toBe(true)
    expect(calls).toEqual([
      {
        argv: ['cmd', '/c', 'start', '', url],
        options: { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true },
      },
    ])
  })

  test('reports failure instead of throwing when the opener is missing', () => {
    const opened = openUrlInBrowser(url, {
      platform: 'linux',
      spawn: () => {
        throw new Error('xdg-open: not found')
      },
    })
    expect(opened).toBe(false)
  })

  test('does not spawn anything on unknown platforms', () => {
    let spawned = false
    const opened = openUrlInBrowser(url, {
      platform: 'sunos',
      spawn: () => {
        spawned = true
        return { exited: Promise.resolve(0) }
      },
    })
    expect(opened).toBe(false)
    expect(spawned).toBe(false)
  })
})
