import { afterEach, describe, expect, test } from 'bun:test';
import {
  activeRunCount,
  acquireRunControl,
  BackupCancelledError,
  cancelRun,
  cancellationErrorFromSignal,
  formatRunTimeoutMessage,
  isRunActive,
  resetRunControlForTests,
  triggerRunTimeout,
} from './run-control';

afterEach(() => {
  resetRunControlForTests();
});

describe('run control registry', () => {
  test('registers a run and removes it on finish', () => {
    const handle = acquireRunControl('h1');
    expect(handle.owned).toBe(true);
    expect(isRunActive('h1')).toBe(true);
    expect(handle.signal.aborted).toBe(false);

    handle.finish();
    expect(isRunActive('h1')).toBe(false);
    expect(activeRunCount()).toBe(0);
  });

  test('a nested acquire reuses the enclosing registration', () => {
    const outer = acquireRunControl('h1', { timeoutMinutes: 10 });
    const inner = acquireRunControl('h1', { timeoutMinutes: 10 });
    expect(inner.owned).toBe(false);
    expect(inner.signal).toBe(outer.signal);

    // The inner finish is a no-op: the enclosing runner owns the entry.
    inner.finish();
    expect(isRunActive('h1')).toBe(true);
    outer.finish();
    expect(isRunActive('h1')).toBe(false);
  });

  test('user cancel aborts with the exact cancelled message', () => {
    const handle = acquireRunControl('h1');
    expect(cancelRun('h1')).toBe(true);
    expect(handle.signal.aborted).toBe(true);

    const error = cancellationErrorFromSignal(handle.signal);
    expect(error).toBeInstanceOf(BackupCancelledError);
    expect(error?.reason).toBe('user');
    expect(error?.message).toBe('Cancelled by user');
  });

  test('cancel on an unknown run reports that nothing was cancelled', () => {
    expect(cancelRun('missing')).toBe(false);
  });

  test('timeout aborts with the minutes in the message', () => {
    const handle = acquireRunControl('h1', { timeoutMinutes: 7 });
    expect(triggerRunTimeout('h1')).toBe(true);

    const error = cancellationErrorFromSignal(handle.signal);
    expect(error?.reason).toBe('timeout');
    expect(error?.message).toBe('Cancelled: run exceeded its time limit of 7 min');
    expect(formatRunTimeoutMessage(7)).toBe('Cancelled: run exceeded its time limit of 7 min');
  });

  test('a timeout timer fires on its own (short test override)', async () => {
    const handle = acquireRunControl('h1', { timeoutMinutes: 2, timeoutMs: 5 });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(handle.signal.aborted).toBe(true);
    expect(cancellationErrorFromSignal(handle.signal)?.reason).toBe('timeout');
    expect(cancellationErrorFromSignal(handle.signal)?.message).toBe(
      'Cancelled: run exceeded its time limit of 2 min'
    );
  });

  test('finish clears the pending timeout timer', async () => {
    const handle = acquireRunControl('h1', { timeoutMinutes: 1, timeoutMs: 5 });
    handle.finish();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handle.signal.aborted).toBe(false);
  });

  test('a signal aborted without our reason still maps to a user cancel', () => {
    const controller = new AbortController();
    controller.abort();
    const error = cancellationErrorFromSignal(controller.signal);
    expect(error?.reason).toBe('user');
    expect(cancellationErrorFromSignal(null)).toBeNull();
  });
});
