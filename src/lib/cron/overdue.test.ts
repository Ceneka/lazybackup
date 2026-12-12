import { describe, expect, test } from 'bun:test'
import {
  estimateCronIntervalMs,
  isBackupOverdue,
  isScheduleOverdue,
} from './overdue'

describe('estimateCronIntervalMs', () => {
  test('daily is about 24h', () => {
    const ms = estimateCronIntervalMs('0 2 * * *', 'UTC')
    expect(ms).toBe(24 * 60 * 60 * 1000)
  })

  test('hourly is 1h', () => {
    const ms = estimateCronIntervalMs('0 * * * *', 'UTC')
    expect(ms).toBe(60 * 60 * 1000)
  })

  test('invalid cron is null', () => {
    expect(estimateCronIntervalMs('not cron', 'UTC')).toBeNull()
  })
})

describe('isScheduleOverdue', () => {
  const now = new Date('2026-08-13T12:00:00.000Z')

  test('not overdue when last run is recent', () => {
    const last = new Date('2026-08-13T10:00:00.000Z')
    expect(isScheduleOverdue('0 * * * *', last, now, 'UTC')).toBe(false)
  })

  test('overdue when last run is older than interval plus 2h grace', () => {
    const last = new Date('2026-08-13T08:00:00.000Z')
    expect(isScheduleOverdue('0 * * * *', last, now, 'UTC')).toBe(true)
  })

  test('never-run uses createdAt', () => {
    const created = new Date('2026-08-10T12:00:00.000Z')
    expect(isScheduleOverdue('0 2 * * *', null, now, 'UTC', created)).toBe(true)
  })

  test('never-run and recent createdAt is not overdue', () => {
    const created = new Date('2026-08-13T11:00:00.000Z')
    expect(isScheduleOverdue('0 2 * * *', null, now, 'UTC', created)).toBe(false)
  })

  test('invalid schedule is never overdue', () => {
    expect(
      isScheduleOverdue('bad', new Date('2000-01-01'), now, 'UTC')
    ).toBe(false)
  })
})

describe('isBackupOverdue', () => {
  const now = new Date('2026-08-13T12:00:00.000Z')
  const config = {
    enabled: true,
    schedule: '0 * * * *',
    createdAt: new Date('2026-08-01T00:00:00.000Z'),
  }

  test('uses the latest run end time', () => {
    expect(
      isBackupOverdue(
        config,
        { status: 'success', endTime: new Date('2026-08-13T11:00:00.000Z') },
        now,
        'UTC'
      )
    ).toBe(false)
    expect(
      isBackupOverdue(
        config,
        { status: 'failed', endTime: new Date('2026-08-13T08:00:00.000Z') },
        now,
        'UTC'
      )
    ).toBe(true)
  })

  test('a running backup is never overdue', () => {
    expect(
      isBackupOverdue(
        config,
        { status: 'running', endTime: null },
        now,
        'UTC'
      )
    ).toBe(false)
  })

  test('disabled backups are never overdue', () => {
    expect(
      isBackupOverdue(
        { ...config, enabled: false },
        { status: 'success', endTime: new Date('2026-08-01T00:00:00.000Z') },
        now,
        'UTC'
      )
    ).toBe(false)
  })

  test('never-run backups fall back to createdAt', () => {
    expect(isBackupOverdue(config, null, now, 'UTC')).toBe(true)
    expect(
      isBackupOverdue(
        { ...config, createdAt: new Date('2026-08-13T11:00:00.000Z') },
        null,
        now,
        'UTC'
      )
    ).toBe(false)
  })
})
