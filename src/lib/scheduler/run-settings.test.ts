import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_SCHEDULED_RUN_RETRIES,
  MAX_MAX_CONCURRENT_RUNS,
  MAX_SCHEDULED_RUN_RETRIES,
  MIN_MAX_CONCURRENT_RUNS,
  MIN_SCHEDULED_RUN_RETRIES,
  parseMaxConcurrentRuns,
  parseScheduledRunRetries,
  validateMaxConcurrentRuns,
  validateScheduledRunRetries,
} from './run-settings'

describe('run-settings parsers', () => {
  test('defaults when the setting is missing or invalid', () => {
    expect(DEFAULT_MAX_CONCURRENT_RUNS).toBe(3)
    expect(DEFAULT_SCHEDULED_RUN_RETRIES).toBe(1)

    for (const value of [null, undefined, '', 'abc', '0', '21', '3.5', '-1']) {
      expect(parseMaxConcurrentRuns(value)).toBe(DEFAULT_MAX_CONCURRENT_RUNS)
    }
    for (const value of [null, undefined, '', 'abc', '4', '1.5', '-1']) {
      expect(parseScheduledRunRetries(value)).toBe(DEFAULT_SCHEDULED_RUN_RETRIES)
    }
  })

  test('parses values in range, trimming whitespace', () => {
    expect(parseMaxConcurrentRuns(' 7 ')).toBe(7)
    expect(parseMaxConcurrentRuns('1')).toBe(MIN_MAX_CONCURRENT_RUNS)
    expect(parseMaxConcurrentRuns('20')).toBe(MAX_MAX_CONCURRENT_RUNS)

    expect(parseScheduledRunRetries(' 0 ')).toBe(MIN_SCHEDULED_RUN_RETRIES)
    expect(parseScheduledRunRetries('3')).toBe(MAX_SCHEDULED_RUN_RETRIES)
  })
})

describe('run-settings validation', () => {
  test('accepts integers at the boundaries', () => {
    expect(validateMaxConcurrentRuns('1')).toBeNull()
    expect(validateMaxConcurrentRuns('20')).toBeNull()
    expect(validateScheduledRunRetries('0')).toBeNull()
    expect(validateScheduledRunRetries('3')).toBeNull()
  })

  test('rejects out-of-range, non-integer and empty values', () => {
    for (const value of ['0', '21', '-1', '1.5', 'ten', '']) {
      expect(validateMaxConcurrentRuns(value)).toContain('maxConcurrentRuns')
    }
    for (const value of ['-1', '4', '2.5', 'one', '']) {
      expect(validateScheduledRunRetries(value)).toContain(
        'scheduledRunRetries'
      )
    }
  })
})
