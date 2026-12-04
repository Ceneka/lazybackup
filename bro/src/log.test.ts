import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LOG_FILE_NAME,
  LOG_MAX_BYTES,
  appendLogLine,
  formatLogLine,
  logFilePath,
  rotateLogIfNeeded,
} from './log'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lazybro-log-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('log file location and lines', () => {
  test('lives next to config.json in the data dir', () => {
    expect(LOG_FILE_NAME).toBe('lazybro.log')
    expect(logFilePath('/data/lazybro')).toBe(path.join('/data/lazybro', 'lazybro.log'))
  })

  test('formats one timestamped line per call', () => {
    const line = formatLogLine(
      ['LazyBro listening on', 'http://127.0.0.1:3789'],
      new Date('2026-01-02T03:04:05.000Z')
    )
    expect(line).toBe('2026-01-02T03:04:05.000Z LazyBro listening on http://127.0.0.1:3789\n')
  })

  test('renders errors with their message and stack, like console does', () => {
    const line = formatLogLine([new Error('boom')], new Date(0))
    expect(line).toContain('Error: boom')
    expect(line.endsWith('\n')).toBe(true)
  })

  test('appends lines and never throws when the directory is missing', () => {
    const dir = tempDir()
    const file = logFilePath(dir)
    appendLogLine(file, ['first'], new Date(0))
    appendLogLine(file, ['second'], new Date(1000))
    expect(fs.readFileSync(file, 'utf8')).toBe(
      '1970-01-01T00:00:00.000Z first\n1970-01-01T00:00:01.000Z second\n'
    )
    expect(() => appendLogLine(path.join(dir, 'missing', 'x.log'), ['lost'])).not.toThrow()
  })
})

describe('log rotation', () => {
  test('moves an oversized log aside to .1 at startup', () => {
    const file = logFilePath(tempDir())
    fs.writeFileSync(file, 'x'.repeat(LOG_MAX_BYTES + 1))
    expect(rotateLogIfNeeded(file)).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
    expect(fs.statSync(`${file}.1`).size).toBe(LOG_MAX_BYTES + 1)
  })

  test('replaces an older .1 copy and leaves a small log alone', () => {
    const file = logFilePath(tempDir())
    fs.writeFileSync(`${file}.1`, 'old')
    fs.writeFileSync(file, 'x'.repeat(11))
    expect(rotateLogIfNeeded(file, 10)).toBe(true)
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(11))

    fs.writeFileSync(file, 'small')
    expect(rotateLogIfNeeded(file, 10)).toBe(false)
    expect(fs.readFileSync(file, 'utf8')).toBe('small')
  })

  test('does nothing when there is no log yet', () => {
    expect(rotateLogIfNeeded(logFilePath(tempDir()))).toBe(false)
  })
})

describe('singleLine', () => {
  test('writes line breaks and other control characters as escapes', async () => {
    const { singleLine } = await import('./log')
    expect(singleLine('a\nb\r\tc')).toBe('a\\x0ab\\x0d\\x09c')
    expect(singleLine('plain path /home/me/Docs')).toBe('plain path /home/me/Docs')
  })

  test('caps the length', async () => {
    const { singleLine } = await import('./log')
    expect(singleLine('x'.repeat(500), 10)).toHaveLength(10)
  })
})
