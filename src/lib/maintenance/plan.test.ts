import { describe, expect, test } from 'bun:test';
import {
  HISTORY_PRUNE_BATCH_SIZE,
  LOG_TRIM_AFTER_DAYS,
  LOG_OUTPUT_TRIM_CHARS,
  isHistoryRowPrunable,
  shouldVacuum,
  type RetentionRow,
} from './plan';

function row(over: Partial<RetentionRow> = {}): RetentionRow {
  return {
    id: 'hist-1',
    configId: 'cfg-1',
    status: 'failed',
    rank: 51,
    mailboxPending: false,
    artifactRemoved: false,
    artifactPath: null,
    ...over,
  };
}

const RULES = { keepPerBackup: 50, protectedIds: new Set<string>() };

describe('isHistoryRowPrunable', () => {
  test('deletes an old failed row that never had an artifact', () => {
    expect(isHistoryRowPrunable(row(), RULES)).toBe(true);
  });

  test('deletes a row whose artifact was removed by retention', () => {
    expect(
      isHistoryRowPrunable(
        row({ status: 'success', artifactRemoved: true, artifactPath: '/backups/x' }),
        RULES
      )
    ).toBe(true);
  });

  test('never deletes a running row, even beyond the keep floor', () => {
    expect(isHistoryRowPrunable(row({ status: 'running', rank: 999 }), RULES)).toBe(false);
  });

  test('never deletes a row still waiting for Bro Space delivery', () => {
    expect(isHistoryRowPrunable(row({ mailboxPending: true }), RULES)).toBe(false);
  });

  test('never deletes one of the newest runs kept per config', () => {
    expect(isHistoryRowPrunable(row({ rank: 50 }), RULES)).toBe(false);
    expect(isHistoryRowPrunable(row({ rank: 1 }), RULES)).toBe(false);
  });

  test('never deletes a success whose artifact still exists', () => {
    expect(
      isHistoryRowPrunable(
        row({ status: 'success', artifactPath: '/backups/x', artifactRemoved: false }),
        RULES
      )
    ).toBe(false);
  });

  test('never deletes a failed row that still has an artifact', () => {
    expect(
      isHistoryRowPrunable(
        row({ status: 'failed', artifactPath: '/backups/x', artifactRemoved: false }),
        RULES
      )
    ).toBe(false);
  });

  test('never deletes the only record of an incomplete version folder', () => {
    expect(isHistoryRowPrunable(row({ versionPath: '/backups/x/2026-01-01_00-00-00' }), RULES)).toBe(
      false
    );
  });

  test('never deletes a protected copy-parent row', () => {
    expect(
      isHistoryRowPrunable(row(), {
        keepPerBackup: 50,
        protectedIds: new Set(['hist-1']),
      })
    ).toBe(false);
  });
});

describe('shouldVacuum', () => {
  test('vacuum only when the freelist is above a quarter of the pages', () => {
    expect(shouldVacuum(0, 1000)).toBe(false);
    expect(shouldVacuum(250, 1000)).toBe(false);
    expect(shouldVacuum(251, 1000)).toBe(true);
  });

  test('handles empty and nonsense inputs safely', () => {
    expect(shouldVacuum(0, 0)).toBe(false);
    expect(shouldVacuum(Number.NaN, 100)).toBe(false);
    expect(shouldVacuum(10, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('constants', () => {
  test('batches and trim thresholds are the documented values', () => {
    expect(HISTORY_PRUNE_BATCH_SIZE).toBe(500);
    expect(LOG_TRIM_AFTER_DAYS).toBe(30);
    expect(LOG_OUTPUT_TRIM_CHARS).toBe(16 * 1024);
  });
});
