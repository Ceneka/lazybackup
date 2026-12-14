import { afterEach, describe, expect, test } from 'bun:test';
import {
  clearFailureNotificationDeferral,
  deferFailureNotification,
  isFailureNotificationDeferred,
  resetFailureNotificationDeferralsForTests,
} from './failure-notify-defer';

afterEach(() => {
  resetFailureNotificationDeferralsForTests();
});

describe('failure notification deferral registry', () => {
  test('registers, checks and clears per history id', () => {
    expect(isFailureNotificationDeferred('h1')).toBe(false);
    deferFailureNotification('h1');
    expect(isFailureNotificationDeferred('h1')).toBe(true);
    expect(isFailureNotificationDeferred('h2')).toBe(false);

    clearFailureNotificationDeferral('h1');
    expect(isFailureNotificationDeferred('h1')).toBe(false);
  });

  test('clear is idempotent for unknown ids', () => {
    clearFailureNotificationDeferral('missing');
    expect(isFailureNotificationDeferred('missing')).toBe(false);
  });
});
