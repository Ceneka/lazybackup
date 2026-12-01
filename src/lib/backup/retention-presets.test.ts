import { describe, expect, test } from 'bun:test';
import { versionsForRetentionWindow } from './retention-presets';

describe('versionsForRetentionWindow', () => {
  test('daily cron over 7 days keeps 7 restore points', () => {
    expect(versionsForRetentionWindow('0 2 * * *', 7, 'UTC')).toBe(7);
  });

  test('hourly cron over 1 week is clamped to 100', () => {
    expect(versionsForRetentionWindow('0 * * * *', 7, 'UTC')).toBe(100);
  });

  test('weekly cron over 3 months is about 13', () => {
    const count = versionsForRetentionWindow('0 3 * * 1', 90, 'UTC');
    expect(count).not.toBeNull();
    expect(count!).toBeGreaterThanOrEqual(12);
    expect(count!).toBeLessThanOrEqual(13);
  });

  test('invalid cron returns null', () => {
    expect(versionsForRetentionWindow('not a cron', 7, 'UTC')).toBeNull();
    expect(versionsForRetentionWindow('0 2 * *', 7)).toBeNull();
  });

  test('invalid timezone returns null', () => {
    expect(versionsForRetentionWindow('0 2 * * *', 7, 'Not/AZone')).toBeNull();
  });

  test('a window with no runs still keeps at least one restore point', () => {
    // A yearly run on Jan 1 is essentially never inside a one-minute window.
    expect(versionsForRetentionWindow('0 0 1 1 *', 1 / 1440, 'UTC')).toBe(1);
  });

  test('a schedule with no upcoming run returns null', () => {
    expect(versionsForRetentionWindow('0 0 31 2 *', 7, 'UTC')).toBeNull();
  });

  test('non-positive windows return null', () => {
    expect(versionsForRetentionWindow('0 2 * * *', 0, 'UTC')).toBeNull();
  });
});
