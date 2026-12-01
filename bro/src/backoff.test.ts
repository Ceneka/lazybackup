import { describe, expect, test } from 'bun:test';
import { SYNC_BACKOFF_CAP_MS, syncDelayMs } from './backoff';

describe('syncDelayMs', () => {
  test('healthy loop keeps the base interval', () => {
    expect(syncDelayMs(45_000, 0)).toBe(45_000);
    expect(syncDelayMs(45_000, -1)).toBe(45_000);
  });

  test('doubles per consecutive failure', () => {
    expect(syncDelayMs(45_000, 1)).toBe(90_000);
    expect(syncDelayMs(45_000, 2)).toBe(180_000);
    expect(syncDelayMs(45_000, 3)).toBe(360_000);
  });

  test('never exceeds 30 minutes and stays finite after many failures', () => {
    expect(syncDelayMs(45_000, 10)).toBe(SYNC_BACKOFF_CAP_MS);
    expect(syncDelayMs(45_000, 10_000)).toBe(SYNC_BACKOFF_CAP_MS);
    expect(Number.isFinite(syncDelayMs(10_000, 5_000))).toBe(true);
  });
});
