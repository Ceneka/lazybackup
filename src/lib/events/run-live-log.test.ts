import { afterEach, describe, expect, test } from 'bun:test';
import {
  LIVE_LOG_MAX_CHARS,
  LIVE_PROGRESS_MAX_LOG_CHARS,
  appendLiveLog,
  beginLiveRun,
  finishLiveRun,
  flushLiveLog,
  getLiveLogSnapshot,
  resetLiveLogForTests,
  setLiveLogThrottleMsForTests,
  setLivePhase,
} from './run-live-log';
import { subscribeBackupEvents, type LazyBackupEvent } from './backup-events';

afterEach(() => {
  resetLiveLogForTests();
});

describe('run-live-log', () => {
  test('leading + trailing throttle, phase updates, flush before finish, cap', async () => {
    setLiveLogThrottleMsForTests(30);
    beginLiveRun('restore', 'r1', 'cfg-1');
    const events: LazyBackupEvent[] = [];
    const unsub = subscribeBackupEvents((event) => {
      if (event.type === 'run.progress') events.push(event);
    });
    try {
      appendLiveLog('restore', 'r1', 'line1\n');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'run.progress',
        kind: 'restore',
        id: 'r1',
        configId: 'cfg-1',
        logAppend: 'line1\n',
      });

      // Within the interval: phase change + log wait for the trailing flush.
      setLivePhase('restore', 'r1', 'extracting');
      appendLiveLog('restore', 'r1', 'line2\n');
      expect(events).toHaveLength(1);

      await Bun.sleep(60);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        type: 'run.progress',
        phase: 'extracting',
        logAppend: 'line2\n',
      });

      appendLiveLog('restore', 'r1', 'tail\n');
      flushLiveLog('restore', 'r1');
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({
        type: 'run.progress',
        logAppend: 'tail\n',
      });

      expect(getLiveLogSnapshot('restore', 'r1')?.log).toBe(
        'line1\nline2\ntail\n'
      );
      finishLiveRun('restore', 'r1');
      expect(getLiveLogSnapshot('restore', 'r1')).toBeNull();
    } finally {
      unsub();
    }
  });

  test('caps each event at 16 KiB with a truncation marker and the run log at 256 KiB', () => {
    setLiveLogThrottleMsForTests(1000);
    beginLiveRun('backup', 'b1', 'cfg-2');
    const events: LazyBackupEvent[] = [];
    const unsub = subscribeBackupEvents((event) => {
      if (event.type === 'run.progress') events.push(event);
    });
    try {
      const big = `${'a'.repeat(20_000)}END`;
      appendLiveLog('backup', 'b1', big);
      expect(events).toHaveLength(1);
      const progress = events[0];
      if (progress.type !== 'run.progress') throw new Error('expected progress');
      expect(progress.logAppend?.length).toBeLessThanOrEqual(
        LIVE_PROGRESS_MAX_LOG_CHARS
      );
      expect(progress.logAppend).toContain('truncated');
      expect(progress.logAppend).toEndWith('END');

      setLiveLogThrottleMsForTests(1000);
      appendLiveLog('backup', 'b1', 'x'.repeat(400_000));
      const snapshot = getLiveLogSnapshot('backup', 'b1');
      expect(snapshot).not.toBeNull();
      expect(snapshot!.log.length).toBeLessThanOrEqual(LIVE_LOG_MAX_CHARS);
      expect(snapshot!.log).toContain('truncated');
      expect(snapshot!.log).toEndWith('x');
    } finally {
      unsub();
    }
  });
});
