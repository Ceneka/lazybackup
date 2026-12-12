import { describe, expect, test } from 'bun:test'
import {
  getMissedFireTime,
  isRunMissed,
  MISSED_RUN_MARGIN_MS,
  planMissedRuns,
  type CatchUpConfig,
} from './catch-up-plan'

function config(
  id: string,
  schedule: string,
  createdAt: Date,
  extra: Partial<CatchUpConfig> = {}
): CatchUpConfig {
  return { id, name: id.toUpperCase(), schedule, createdAt, enabled: true, ...extra }
}

describe('isRunMissed', () => {
  test('daily 03:00 is missed once the next fire has passed', () => {
    const ref = new Date('2026-12-09T03:00:00.000Z')
    const now = new Date('2026-12-10T05:00:00.000Z')

    expect(isRunMissed('0 3 * * *', ref, now, 'UTC')).toBe(true)
    expect(getMissedFireTime('0 3 * * *', ref, now, 'UTC')?.toISOString()).toBe(
      '2026-12-10T03:00:00.000Z'
    )
  })

  test('not missed before the next fire', () => {
    const ref = new Date('2026-12-09T03:00:00.000Z')
    const now = new Date('2026-12-10T02:00:00.000Z')

    expect(isRunMissed('0 3 * * *', ref, now, 'UTC')).toBe(false)
  })

  test('a fire younger than the safety margin does not count', () => {
    const ref = new Date('2026-12-09T03:00:00.000Z')
    const fire = new Date('2026-12-10T03:00:00.000Z')

    expect(
      isRunMissed('0 3 * * *', ref, new Date(fire.getTime() + 30_000), 'UTC')
    ).toBe(false)
    expect(
      isRunMissed(
        '0 3 * * *',
        ref,
        new Date(fire.getTime() + MISSED_RUN_MARGIN_MS + 1_000),
        'UTC'
      )
    ).toBe(true)
  })

  test('a never-run config uses its createdAt', () => {
    const now = new Date('2026-12-11T12:00:00.000Z')
    const createdAt = new Date('2026-12-08T12:00:00.000Z')

    expect(isRunMissed('0 3 * * *', createdAt, now, 'UTC')).toBe(true)
  })

  test('invalid cron expressions are never missed', () => {
    expect(
      isRunMissed('not cron', new Date('2020-01-01T00:00:00.000Z'), new Date(), 'UTC')
    ).toBe(false)
  })

  test('respects the app timezone', () => {
    // 2026-12-10 01:00 in Buenos Aires (UTC-3) / 04:00 UTC.
    const ref = new Date('2026-12-10T04:00:00.000Z')
    // 2026-12-10 03:30 in Buenos Aires / 06:30 UTC: the 03:00 local fire passed.
    const now = new Date('2026-12-10T06:30:00.000Z')

    expect(
      isRunMissed('0 3 * * *', ref, now, 'America/Argentina/Buenos_Aires')
    ).toBe(true)
    // In UTC the next 03:00 fire is still ahead.
    expect(isRunMissed('0 3 * * *', ref, now, 'UTC')).toBe(false)
  })
})

describe('planMissedRuns', () => {
  const now = new Date('2026-12-11T12:00:00.000Z')

  test('plans a never-run config from createdAt', () => {
    const plan = planMissedRuns(
      [config('a', '0 3 * * *', new Date('2026-12-08T12:00:00.000Z'))],
      {},
      now,
      'UTC'
    )

    expect(plan.map((item) => item.id)).toEqual(['a'])
  })

  test('skips disabled configs, running configs and invalid schedules', () => {
    const plan = planMissedRuns(
      [
        config('disabled', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z'), {
          enabled: false,
        }),
        config('running', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z')),
        config('invalid', 'not cron', new Date('2026-12-01T00:00:00.000Z')),
      ],
      {
        running: {
          startTime: new Date('2026-12-10T03:00:00.000Z'),
          status: 'running',
        },
      },
      now,
      'UTC'
    )

    expect(plan).toEqual([])
  })

  test('skips configs whose next fire is still ahead', () => {
    const plan = planMissedRuns(
      [config('a', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z'))],
      {
        a: { startTime: new Date('2026-12-11T03:00:00.000Z'), status: 'success' },
      },
      now,
      'UTC'
    )

    expect(plan).toEqual([])
  })

  test('orders missed runs by missed fire time, oldest first', () => {
    // Alpha missed 2026-12-10 03:00, Beta missed 2026-12-09 03:00.
    const plan = planMissedRuns(
      [
        config('alpha', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z')),
        config('beta', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z')),
      ],
      {
        alpha: {
          startTime: new Date('2026-12-09T03:00:00.000Z'),
          status: 'success',
        },
        beta: {
          startTime: new Date('2026-12-08T03:00:00.000Z'),
          status: 'failed',
        },
      },
      now,
      'UTC'
    )

    expect(plan.map((item) => item.id)).toEqual(['beta', 'alpha'])
    expect(plan[0]?.missedFireTime.toISOString()).toBe('2026-12-09T03:00:00.000Z')
  })

  test('skips linked copies (they run from their parent, not a cron)', () => {
    const plan = planMissedRuns(
      [
        config('parent', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z')),
        config('copy', '0 0 1 1 *', new Date('2026-12-01T00:00:00.000Z'), {
          copyOfConfigId: 'parent',
        }),
      ],
      {},
      now,
      'UTC'
    )

    expect(plan.map((item) => item.id)).toEqual(['parent'])
  })

  test('uses the app timezone when planning', () => {
    const ref = new Date('2026-12-10T04:00:00.000Z')
    const at = new Date('2026-12-10T06:30:00.000Z')

    const inBuenosAires = planMissedRuns(
      [config('a', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z'))],
      { a: { startTime: ref, status: 'success' } },
      at,
      'America/Argentina/Buenos_Aires'
    )
    const inUtc = planMissedRuns(
      [config('a', '0 3 * * *', new Date('2026-12-01T00:00:00.000Z'))],
      { a: { startTime: ref, status: 'success' } },
      at,
      'UTC'
    )

    expect(inBuenosAires.map((item) => item.id)).toEqual(['a'])
    expect(inUtc).toEqual([])
  })
})
