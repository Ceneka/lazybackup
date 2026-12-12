import { describe, expect, test } from 'bun:test';
import {
  SUGGEST_MAX_GB,
  SUGGEST_MIN_GB,
  suggestQuota,
  versionsKeptFor,
} from './suggest-quota';

const GB = 1e9;

describe('suggestQuota', () => {
  test('no configs means no data and the floor value', () => {
    expect(suggestQuota([])).toEqual({
      suggestedGb: SUGGEST_MIN_GB,
      basisBytes: 0,
      configsCounted: 0,
    });
  });

  test('ignores disabled configs and configs without a successful run', () => {
    const result = suggestQuota([
      { enabled: false, latestSuccessBytes: 50 * GB, versionsKept: 1 },
      { enabled: true, latestSuccessBytes: null, versionsKept: 1 },
    ]);
    expect(result.configsCounted).toBe(0);
    expect(result.basisBytes).toBe(0);
    expect(result.suggestedGb).toBe(SUGGEST_MIN_GB);
  });

  test('multiplies each config by versions kept and adds 25% headroom', () => {
    const result = suggestQuota([
      { enabled: true, latestSuccessBytes: 20 * GB, versionsKept: 3 },
      { enabled: true, latestSuccessBytes: 10 * GB, versionsKept: 1 },
    ]);
    // basis = 60 GB + 10 GB = 70 GB; * 1.25 = 87.5 -> ceil 88
    expect(result.basisBytes).toBe(70 * GB);
    expect(result.configsCounted).toBe(2);
    expect(result.suggestedGb).toBe(88);
  });

  test('rounds up to the next whole GB', () => {
    const result = suggestQuota([
      { enabled: true, latestSuccessBytes: 40 * GB + 1, versionsKept: 1 },
    ]);
    // 40 GB + 1 byte * 1.25 = 50.00000125 GB -> 51
    expect(result.suggestedGb).toBe(51);
  });

  test('clamps small usage up to the minimum', () => {
    const result = suggestQuota([
      { enabled: true, latestSuccessBytes: 1 * GB, versionsKept: 1 },
    ]);
    expect(result.suggestedGb).toBe(SUGGEST_MIN_GB);
    expect(result.configsCounted).toBe(1);
  });

  test('clamps huge usage down to the maximum', () => {
    const result = suggestQuota([
      { enabled: true, latestSuccessBytes: 1e15, versionsKept: 1 },
    ]);
    expect(result.suggestedGb).toBe(SUGGEST_MAX_GB);
  });

  test('a zero-byte successful run still counts as data', () => {
    const result = suggestQuota([
      { enabled: true, latestSuccessBytes: 0, versionsKept: 1 },
    ]);
    expect(result.configsCounted).toBe(1);
    expect(result.suggestedGb).toBe(SUGGEST_MIN_GB);
  });
});

describe('versionsKeptFor', () => {
  test('versioning off keeps one copy regardless of versionsToKeep', () => {
    expect(versionsKeptFor({ enableVersioning: false, versionsToKeep: 9 })).toBe(1);
  });

  test('versioning on uses versionsToKeep, defaulting to 1', () => {
    expect(versionsKeptFor({ enableVersioning: true, versionsToKeep: 5 })).toBe(5);
    expect(versionsKeptFor({ enableVersioning: true, versionsToKeep: null })).toBe(1);
    expect(versionsKeptFor({ enableVersioning: true, versionsToKeep: 0 })).toBe(1);
  });

  test('smart retention estimates the daily + weekly + monthly slots', () => {
    expect(
      versionsKeptFor({
        enableVersioning: true,
        versionsToKeep: 5,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: 7,
        gfsKeepWeekly: 4,
        gfsKeepMonthly: 12,
      })
    ).toBe(23);
    expect(
      versionsKeptFor({
        enableVersioning: true,
        versionsToKeep: 5,
        versionRetentionMode: 'gfs',
        gfsKeepDaily: null,
        gfsKeepWeekly: null,
        gfsKeepMonthly: null,
      })
    ).toBe(23);
  });
});
