import { describe, expect, test } from 'bun:test'
import { scheduleQuit } from './quit'

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('scheduleQuit', () => {
  test('stops the server, then exits 0, after the delay (never synchronously)', async () => {
    const calls: string[] = []
    scheduleQuit(
      { stop: () => calls.push('stop'), exit: (code) => calls.push(`exit ${code}`) },
      5
    )
    expect(calls).toEqual([])
    await wait(40)
    expect(calls).toEqual(['stop', 'exit 0'])
  })

  test('still exits when stopping the server throws', async () => {
    const calls: string[] = []
    scheduleQuit(
      {
        stop: () => {
          throw new Error('busy')
        },
        exit: (code) => calls.push(`exit ${code}`),
      },
      0
    )
    await wait(20)
    expect(calls).toEqual(['exit 0'])
  })
})
