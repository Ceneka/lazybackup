import { describe, expect, test } from 'bun:test'
import {
  isBackupOverdue,
  isRunStuck,
  isScheduleOverdue,
} from './overdue'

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

  test('a weekday schedule is quiet over the weekend and late on Tuesday', () => {
    const friday = new Date('2026-08-14T02:10:00.000Z')
    const at = (iso: string) =>
      isScheduleOverdue('0 2 * * 1-5', friday, new Date(iso), 'UTC')
    expect(at('2026-08-16T12:00:00.000Z')).toBe(false)
    expect(at('2026-08-17T03:00:00.000Z')).toBe(false)
    expect(at('2026-08-17T05:00:00.000Z')).toBe(true)
  })

  test('a run that ended late in the queue does not make the next one late', () => {
    // Fires at 02:00 but waited for a slot and ended at 09:00.
    const last = new Date('2026-08-12T09:00:00.000Z')
    const at = (iso: string) =>
      isScheduleOverdue('0 2 * * *', last, new Date(iso), 'UTC')
    expect(at('2026-08-13T06:00:00.000Z')).toBe(false)
    expect(at('2026-08-13T12:00:00.000Z')).toBe(true)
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

  const success = (endTime: string) => ({
    latestRun: { status: 'success', endTime: new Date(endTime) },
    lastSuccessEndedAt: new Date(endTime),
  })

  test('uses the last success', () => {
    expect(isBackupOverdue(config, success('2026-08-13T11:00:00.000Z'), now, 'UTC')).toBe(false)
    expect(isBackupOverdue(config, success('2026-08-13T08:00:00.000Z'), now, 'UTC')).toBe(true)
  })

  test('failed and interrupted runs do not count as a backup', () => {
    expect(
      isBackupOverdue(
        config,
        {
          latestRun: { status: 'failed', endTime: new Date('2026-08-13T11:59:00.000Z') },
          lastSuccessEndedAt: new Date('2026-08-13T08:00:00.000Z'),
        },
        now,
        'UTC'
      )
    ).toBe(true)
  })

  test('a running backup is not overdue until it looks stuck', () => {
    const running = (startTime: string) => ({
      latestRun: { status: 'running', startTime, endTime: null },
      lastSuccessEndedAt: new Date('2026-08-01T00:00:00.000Z'),
    })
    // Hourly backup: a day of running is the minimum before it is reported.
    expect(isBackupOverdue(config, running('2026-08-12T13:00:00.000Z'), now, 'UTC')).toBe(false)
    expect(isBackupOverdue(config, running('2026-08-12T11:00:00.000Z'), now, 'UTC')).toBe(true)
  })

  test('a weekly backup may run for days before it looks stuck', () => {
    const weekly = { ...config, schedule: '0 2 * * 0' }
    const run = { status: 'running', startTime: '2026-08-09T02:00:00.000Z', endTime: null }
    expect(isRunStuck(weekly, run, now, 'UTC')).toBe(false)
    expect(isRunStuck(weekly, run, new Date('2026-08-16T05:00:00.000Z'), 'UTC')).toBe(true)
  })

  test('disabled backups are never overdue', () => {
    expect(
      isBackupOverdue(
        { ...config, enabled: false },
        success('2026-08-01T00:00:00.000Z'),
        now,
        'UTC'
      )
    ).toBe(false)
  })

  const never = { latestRun: null, lastSuccessEndedAt: null }

  test('never-run backups fall back to createdAt', () => {
    expect(isBackupOverdue(config, never, now, 'UTC')).toBe(true)
    expect(
      isBackupOverdue(
        { ...config, createdAt: new Date('2026-08-13T11:00:00.000Z') },
        never,
        now,
        'UTC'
      )
    ).toBe(false)
  })
})
