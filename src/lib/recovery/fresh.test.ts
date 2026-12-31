import { describe, expect, test } from 'bun:test';
import { canRecoverFromCounts } from './fresh';

describe('canRecoverFromCounts', () => {
  test('allows a fresh install and one friend without backups', () => {
    expect(canRecoverFromCounts({ peers: 0, backupConfigs: 0 })).toBe(true);
    expect(canRecoverFromCounts({ peers: 1, backupConfigs: 0 })).toBe(true);
  });

  test('refuses an instance with backups or several friends', () => {
    expect(canRecoverFromCounts({ peers: 0, backupConfigs: 1 })).toBe(false);
    expect(canRecoverFromCounts({ peers: 2, backupConfigs: 0 })).toBe(false);
  });
});
