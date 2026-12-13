import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_GFS_RETENTION,
  describeGfsRetention,
  describeVersionRetention,
  estimateGfsKeep,
  selectVersionsToKeep,
  shouldPruneVersions,
  versionCalendar,
  versionRetentionPolicyFromConfig,
} from './gfs-retention';
import { formatVersionTimestamp, selectVersionDirNamesToDeleteByPolicy } from './version-dirs';

const GFS = (keepDaily: number, keepWeekly: number, keepMonthly: number) => ({
  keepDaily,
  keepWeekly,
  keepMonthly,
});

describe('selectVersionsToKeep', () => {
  test('always keeps the newest version, even with every tier at zero', () => {
    expect(
      selectVersionsToKeep(
        [
          { name: '2026-01-01_00-00-00' },
          { name: '2026-01-02_00-00-00' },
          { name: '2026-01-03_00-00-00' },
        ],
        GFS(0, 0, 0),
        'UTC'
      )
    ).toEqual(['2026-01-03_00-00-00']);
  });

  test('daily keeps the newest version of each of the last D days with versions', () => {
    const versions = [
      { name: '2026-01-01_01-00-00' },
      { name: '2026-01-01_02-00-00' },
      { name: '2026-01-02_01-00-00' },
      { name: '2026-01-03_01-00-00' },
      { name: '2026-01-03_02-00-00' },
    ];

    expect(selectVersionsToKeep(versions, GFS(2, 0, 0), 'UTC')).toEqual([
      '2026-01-03_02-00-00',
      '2026-01-02_01-00-00',
    ]);
    expect(selectVersionsToKeep(versions, GFS(1, 0, 0), 'UTC')).toEqual([
      '2026-01-03_02-00-00',
    ]);
  });

  test('weekly buckets start on Monday (ISO weeks), not on the run day', () => {
    const versions = [
      // Sunday 2026-08-02 and Monday 2026-08-03 are different ISO weeks.
      { name: '2026-07-27_10-00-00' },
      { name: '2026-08-02_23-00-00' },
      { name: '2026-08-03_00-00-00' },
      { name: '2026-08-09_23-00-00' },
    ];

    expect(selectVersionsToKeep(versions, GFS(0, 2, 0), 'UTC')).toEqual([
      '2026-08-09_23-00-00',
      '2026-08-02_23-00-00',
    ]);
  });

  test('monthly keeps the newest version of each of the last M months', () => {
    const versions = [
      { name: '2026-01-05_00-00-00' },
      { name: '2026-01-20_00-00-00' },
      { name: '2026-02-01_00-00-00' },
      { name: '2026-03-03_00-00-00' },
    ];

    expect(selectVersionsToKeep(versions, GFS(0, 0, 2), 'UTC')).toEqual([
      '2026-03-03_00-00-00',
      '2026-02-01_00-00-00',
    ]);
    expect(selectVersionsToKeep(versions, GFS(0, 0, 3), 'UTC')).toEqual([
      '2026-03-03_00-00-00',
      '2026-02-01_00-00-00',
      '2026-01-20_00-00-00',
    ]);
  });

  test('tiers are a union: daily + weekly + monthly together', () => {
    const versions = [
      { name: '2026-01-15_00-00-00' }, // January
      { name: '2026-02-10_00-00-00' }, // February
      { name: '2026-03-04_00-00-00' }, // March, newest week/day
    ];

    const kept = selectVersionsToKeep(versions, GFS(1, 1, 2), 'UTC');
    expect(kept).toEqual(['2026-03-04_00-00-00', '2026-02-10_00-00-00']);
    // Monthly 2 already covers Feb+Mar; the union never duplicates a name.
    expect(new Set(kept).size).toBe(kept.length);
  });

  test('fewer versions than slots keeps them all', () => {
    const versions = [
      { name: '2026-01-01_00-00-00' },
      { name: '2026-01-02_00-00-00' },
    ];
    expect(selectVersionsToKeep(versions, GFS(7, 4, 12), 'UTC')).toEqual([
      '2026-01-02_00-00-00',
      '2026-01-01_00-00-00',
    ]);
  });

  test('collision suffixes sort numerically, so -10 is newer than -2', () => {
    const versions = [
      { name: '2026-08-07_23-15-02' },
      { name: '2026-08-07_23-15-02-2' },
      { name: '2026-08-07_23-15-02-10' },
    ];
    expect(selectVersionsToKeep(versions, GFS(1, 0, 0), 'UTC')).toEqual([
      '2026-08-07_23-15-02-10',
    ]);
  });

  test('a DST spring-forward day still counts as one calendar day', () => {
    // Europe/Madrid: 2026-03-29 is 23 h long (02:00 → 03:00).
    const versions = [
      { name: '2026-03-28_02-00-00' },
      { name: '2026-03-29_01-30-00' },
      { name: '2026-03-29_03-30-00' },
    ];
    expect(selectVersionsToKeep(versions, GFS(1, 0, 0), 'Europe/Madrid')).toEqual([
      '2026-03-29_03-30-00',
    ]);
    expect(selectVersionsToKeep(versions, GFS(2, 0, 0), 'Europe/Madrid')).toEqual([
      '2026-03-29_03-30-00',
      '2026-03-28_02-00-00',
    ]);
  });

  test('a DST fall-back day (repeated hour) still counts as one day', () => {
    // Europe/Madrid: 2026-10-25 is 25 h long (03:00 → 02:00), 02:30 happens twice.
    const versions = [
      { name: '2026-10-24_12-00-00' },
      { name: '2026-10-25_00-30-00' },
      { name: '2026-10-25_02-30-00' },
      { name: '2026-10-25_02-30-00-2' },
    ];
    expect(selectVersionsToKeep(versions, GFS(1, 0, 0), 'Europe/Madrid')).toEqual([
      '2026-10-25_02-30-00-2',
    ]);
  });

  test('a run at 23:30 in Buenos Aires is bucketed on its local date', () => {
    const timeZone = 'America/Argentina/Buenos_Aires';
    // 2026-12-13T02:30Z = Dec 12 23:30 local; 2026-12-13T03:30Z = Dec 13 00:30 local.
    // Named in the app timezone the two runs are different calendar days, so
    // "keep 2 daily" keeps both.
    const late = formatVersionTimestamp(new Date('2026-12-13T02:30:00Z'), timeZone);
    const early = formatVersionTimestamp(new Date('2026-12-13T03:30:00Z'), timeZone);
    expect(late).toBe('2026-12-12_23-30-00');
    expect(early).toBe('2026-12-13_00-30-00');
    expect(versionCalendar({ name: late }, timeZone)?.day).toBe('2026-12-12');
    expect(selectVersionsToKeep([{ name: late }, { name: early }], GFS(2, 0, 0), timeZone)).toEqual([
      '2026-12-13_00-30-00',
      '2026-12-12_23-30-00',
    ]);

    // The same instants named in UTC share Dec 13, which is the bug this fixes:
    // the daily tier then sees one bucket and drops the older run.
    const lateUtc = formatVersionTimestamp(new Date('2026-12-13T02:30:00Z'), 'UTC');
    const earlyUtc = formatVersionTimestamp(new Date('2026-12-13T03:30:00Z'), 'UTC');
    expect(versionCalendar({ name: lateUtc }, 'UTC')?.day).toBe('2026-12-13');
    expect(selectVersionsToKeep([{ name: lateUtc }, { name: earlyUtc }], GFS(2, 0, 0), 'UTC')).toEqual([
      '2026-12-13_03-30-00',
    ]);
  });

  test('version folder names are wall-clock days, independent of the timezone', () => {
    // 00:10 local on Jan 2 is still Jan 1 in UTC; the folder name is the
    // calendar identity, so the newest Jan 2 copy is kept in both zones.
    const versions = [
      { name: '2026-01-01_23-50-00' },
      { name: '2026-01-02_00-10-00' },
    ];
    for (const timeZone of ['UTC', 'America/New_York', 'Pacific/Auckland']) {
      expect(selectVersionsToKeep(versions, GFS(1, 0, 0), timeZone)).toEqual([
        '2026-01-02_00-10-00',
      ]);
    }
  });

  test('falls back to the candidate time in the app timezone', () => {
    const versions = [
      // 2026-01-02T03:00Z = Jan 1 22:00 in New York, Jan 2 in UTC.
      { name: 'snapshot-a', time: new Date('2026-01-02T03:00:00Z') },
      { name: 'snapshot-b', time: new Date('2026-01-02T05:00:00Z') },
    ];

    expect(selectVersionsToKeep(versions, GFS(1, 0, 0), 'UTC')).toEqual([
      'snapshot-b',
    ]);
    expect(selectVersionsToKeep(versions, GFS(2, 0, 0), 'UTC')).toEqual(['snapshot-b']);
    expect(
      selectVersionsToKeep(versions, GFS(2, 0, 0), 'America/New_York')
    ).toEqual(['snapshot-b', 'snapshot-a']);
  });

  test('versions without a name or time can only survive as the newest', () => {
    expect(
      selectVersionsToKeep(
        [{ name: 'unknown-old' }, { name: '2026-05-01_00-00-00' }],
        GFS(7, 4, 12),
        'UTC'
      )
    ).toEqual(['2026-05-01_00-00-00']);
  });
});

describe('versionCalendar', () => {
  test('derives day, ISO week and month from the folder name', () => {
    expect(versionCalendar({ name: '2026-08-03_00-00-00' }, 'UTC')).toEqual({
      day: '2026-08-03',
      week: '2026-W32',
      month: '2026-08',
    });
    // Sunday belongs to the week that started the previous Monday.
    expect(versionCalendar({ name: '2026-08-09_23-00-00' }, 'UTC')?.week).toBe('2026-W32');
    expect(versionCalendar({ name: '2026-08-10_00-00-00' }, 'UTC')?.week).toBe('2026-W33');
  });

  test('ignores invalid calendar dates in a version-looking name', () => {
    expect(versionCalendar({ name: '2026-02-31_00-00-00' }, 'UTC')).toBeNull();
  });
});

describe('retention policy config', () => {
  test('legacy rows keep count mode and their N', () => {
    const policy = versionRetentionPolicyFromConfig({
      enableVersioning: true,
      versionsToKeep: 5,
    });
    expect(policy).toEqual({ mode: 'count', versionsToKeep: 5 });
    expect(shouldPruneVersions({ enableVersioning: true, versionsToKeep: 5 })).toBe(true);
  });

  test('a null count means no pruning (unchanged behavior)', () => {
    const policy = versionRetentionPolicyFromConfig({
      enableVersioning: true,
      versionsToKeep: null,
      versionRetentionMode: 'count',
    });
    expect(policy).toEqual({ mode: 'count', versionsToKeep: 0 });
    expect(shouldPruneVersions({ enableVersioning: true, versionsToKeep: null })).toBe(false);
  });

  test('gfs uses stored numbers, falling back to 7/4/12', () => {
    expect(
      versionRetentionPolicyFromConfig({
        enableVersioning: true,
        versionRetentionMode: 'gfs',
        versionsToKeep: 5,
      })
    ).toEqual({
      mode: 'gfs',
      keepDaily: DEFAULT_GFS_RETENTION.keepDaily,
      keepWeekly: DEFAULT_GFS_RETENTION.keepWeekly,
      keepMonthly: DEFAULT_GFS_RETENTION.keepMonthly,
    });
    expect(
      versionRetentionPolicyFromConfig({
        enableVersioning: true,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 3,
        gfsKeepWeekly: null,
        gfsKeepMonthly: 6,
      })
    ).toEqual({ mode: 'gfs', keepDaily: 3, keepWeekly: 4, keepMonthly: 6 });
  });

  test('gfs prunes even with every tier at zero; versioning must be on', () => {
    expect(
      shouldPruneVersions({
        enableVersioning: true,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 0,
        gfsKeepWeekly: 0,
        gfsKeepMonthly: 0,
      })
    ).toBe(true);
    expect(
      shouldPruneVersions({ enableVersioning: false, versionRetentionMode: 'gfs' })
    ).toBe(false);
  });

  test('summaries describe the policy', () => {
    expect(describeGfsRetention(GFS(7, 4, 12))).toBe('7 daily, 4 weekly, 12 monthly');
    expect(describeGfsRetention(GFS(0, 4, 0))).toBe('4 weekly');
    expect(describeGfsRetention(GFS(0, 0, 0))).toBe('newest only');
    expect(describeVersionRetention({ mode: 'count', versionsToKeep: 5 })).toBe('keep 5');
    expect(
      describeVersionRetention({ mode: 'gfs', ...GFS(7, 4, 12) })
    ).toBe('smart: 7 daily, 4 weekly, 12 monthly');
    expect(estimateGfsKeep(GFS(7, 4, 12))).toBe(23);
  });
});

describe('selectVersionDirNamesToDeleteByPolicy', () => {
  const names = [
    '2026-01-01_00-00-00',
    '2026-01-02_00-00-00',
    '2026-01-03_00-00-00',
    '2026-01-04_00-00-00',
  ];

  test('count mode deletes the oldest beyond N and honors protection', () => {
    expect(selectVersionDirNamesToDeleteByPolicy(names, 2)).toEqual([
      '2026-01-02_00-00-00',
      '2026-01-01_00-00-00',
    ]);
    expect(
      selectVersionDirNamesToDeleteByPolicy(names, 2, {
        protectedNames: ['2026-01-01_00-00-00'],
      })
    ).toEqual(['2026-01-02_00-00-00']);
  });

  test('gfs mode deletes versions outside the daily/weekly/monthly union', () => {
    expect(
      selectVersionDirNamesToDeleteByPolicy(
        names,
        { mode: 'gfs', ...GFS(2, 0, 0) },
        { timeZone: 'UTC' }
      )
    ).toEqual(['2026-01-02_00-00-00', '2026-01-01_00-00-00']);
  });

  test('gfs mode never deletes the protected just-written version', () => {
    // A future-dated copy wins the calendar union; the run that just finished
    // after the clock was corrected must still survive.
    const withFuture = [
      '2026-01-01_00-00-00',
      '2026-01-02_00-00-00',
      '2026-01-03_00-00-00',
      '2030-01-01_00-00-00',
    ];
    expect(
      selectVersionDirNamesToDeleteByPolicy(
        withFuture,
        { mode: 'gfs', ...GFS(1, 0, 0) },
        { timeZone: 'UTC', protectedNames: ['2026-01-03_00-00-00'] }
      )
    ).toEqual(['2026-01-02_00-00-00', '2026-01-01_00-00-00']);
  });

  test('ignores names that are not version folders', () => {
    expect(
      selectVersionDirNamesToDeleteByPolicy(
        ['notes.txt', '2026-01-01_00-00-00', '2026-01-02_00-00-00'],
        1
      )
    ).toEqual(['2026-01-01_00-00-00']);
  });
});
