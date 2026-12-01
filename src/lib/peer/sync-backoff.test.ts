import { describe, expect, test } from 'bun:test';
import {
  PEER_SYNC_BACKOFF_CAP_MS,
  SyncBackoff,
  syncBackoffDelayMs,
} from './sync-backoff';

describe('syncBackoffDelayMs', () => {
  test('healthy peer keeps the base interval', () => {
    expect(syncBackoffDelayMs(45_000, 0)).toBe(45_000);
  });

  test('doubles per consecutive failure from the 45 s base', () => {
    expect(syncBackoffDelayMs(45_000, 1)).toBe(90_000);
    expect(syncBackoffDelayMs(45_000, 2)).toBe(180_000);
    expect(syncBackoffDelayMs(45_000, 3)).toBe(360_000);
  });

  test('caps at 30 minutes and stays finite', () => {
    expect(syncBackoffDelayMs(45_000, 6)).toBe(PEER_SYNC_BACKOFF_CAP_MS);
    expect(syncBackoffDelayMs(45_000, 100_000)).toBe(PEER_SYNC_BACKOFF_CAP_MS);
  });
});

describe('SyncBackoff', () => {
  test('a failing peer is skipped until its next attempt time', () => {
    const backoff = new SyncBackoff(45_000);
    expect(backoff.isDue('p1', 0)).toBe(true);
    backoff.record('p1', true, 0);
    expect(backoff.failures('p1')).toBe(1);
    expect(backoff.isDue('p1', 89_999)).toBe(false);
    expect(backoff.isDue('p1', 90_000)).toBe(true);
    backoff.record('p1', true, 90_000);
    expect(backoff.failures('p1')).toBe(2);
    expect(backoff.isDue('p1', 90_000 + 179_999)).toBe(false);
  });

  test('a success clears the streak, and other peers are unaffected', () => {
    const backoff = new SyncBackoff(45_000);
    backoff.record('p1', true, 0);
    backoff.record('p2', true, 0);
    backoff.record('p1', false, 1_000);
    expect(backoff.failures('p1')).toBe(0);
    expect(backoff.isDue('p1', 1_000)).toBe(true);
    expect(backoff.failures('p2')).toBe(1);
  });

  test('reset makes a peer due immediately (Sync now)', () => {
    const backoff = new SyncBackoff(45_000);
    backoff.record('p1', true, 0);
    backoff.reset('p1');
    expect(backoff.isDue('p1', 1)).toBe(true);
    expect(backoff.failures('p1')).toBe(0);
  });
});
