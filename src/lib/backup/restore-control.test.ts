import { afterEach, describe, expect, test } from 'bun:test';
import { BackupCancelledError } from './run-control';
import {
  acquireRestoreControl,
  activeRestoreCount,
  cancelRestore,
  isRestoreActive,
  resetRestoreControlForTests,
} from './restore-control';

afterEach(() => {
  resetRestoreControlForTests();
});

describe('restore-control', () => {
  test('registers, aborts with the shared cancellation error and finishes', () => {
    const handle = acquireRestoreControl('restore-1');
    expect(handle.owned).toBe(true);
    expect(isRestoreActive('restore-1')).toBe(true);
    expect(cancelRestore('restore-1')).toBe(true);
    expect(handle.signal.aborted).toBe(true);
    expect(handle.signal.reason).toBeInstanceOf(BackupCancelledError);
    expect((handle.signal.reason as Error).message).toBe('Cancelled by user');
    handle.finish();
    expect(isRestoreActive('restore-1')).toBe(false);
    expect(cancelRestore('restore-1')).toBe(false);
    expect(activeRestoreCount()).toBe(0);
  });

  test('a second acquire reuses the controller and cannot finish it', () => {
    const first = acquireRestoreControl('restore-2');
    const second = acquireRestoreControl('restore-2');
    expect(second.owned).toBe(false);
    expect(second.signal).toBe(first.signal);
    second.finish();
    expect(isRestoreActive('restore-2')).toBe(true);
    first.finish();
    expect(isRestoreActive('restore-2')).toBe(false);
  });
});
