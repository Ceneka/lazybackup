import { describe, expect, test } from 'bun:test';
import {
  isRunnableBackupConfig,
  runBackupWithFreshConfig,
  type RunnableBackupConfig,
} from './fresh-config';

type TestConfig = RunnableBackupConfig & { serverId?: string };

const stale: TestConfig = {
  id: 'cfg-1',
  name: 'Stale name',
  enabled: true,
  serverId: 'old-server',
};

describe('isRunnableBackupConfig', () => {
  test('accepts only enabled, non-copy configs', () => {
    expect(isRunnableBackupConfig(stale)).toBe(true);
    expect(isRunnableBackupConfig({ ...stale, enabled: false })).toBe(false);
    expect(isRunnableBackupConfig({ ...stale, copyOfConfigId: 'parent' })).toBe(
      false
    );
    expect(isRunnableBackupConfig(null)).toBe(false);
    expect(isRunnableBackupConfig(undefined)).toBe(false);
  });
});

describe('runBackupWithFreshConfig', () => {
  test('reloads the config and runs with the fresh row', async () => {
    const fresh: TestConfig = { ...stale, name: 'Fresh name', serverId: 'new-server' };
    const started: TestConfig[] = [];
    const logs: string[] = [];

    const startedRun = await runBackupWithFreshConfig(stale, {
      loadConfig: async (id) => {
        expect(id).toBe(stale.id);
        return fresh;
      },
      startRun: async (config) => {
        started.push(config);
      },
      log: (line) => logs.push(line),
    });

    expect(startedRun).toBe(true);
    expect(started).toEqual([fresh]);
    expect(started[0]?.serverId).toBe('new-server');
    expect(logs.some((line) => line.includes('Fresh name'))).toBe(true);
  });

  test('skips when the config was deleted', async () => {
    let startedRuns = 0;
    const logs: string[] = [];

    const started = await runBackupWithFreshConfig(stale, {
      loadConfig: async () => null,
      startRun: async () => {
        startedRuns += 1;
      },
      log: (line) => logs.push(line),
    });

    expect(started).toBe(false);
    expect(startedRuns).toBe(0);
    expect(logs[0]).toContain('Skipping scheduled run');
  });

  test('skips a config that was disabled after scheduling', async () => {
    let startedRuns = 0;
    const started = await runBackupWithFreshConfig(stale, {
      loadConfig: async () => ({ ...stale, enabled: false }),
      startRun: async () => {
        startedRuns += 1;
      },
      log: () => undefined,
    });

    expect(started).toBe(false);
    expect(startedRuns).toBe(0);
  });

  test('skips a config that became a linked copy', async () => {
    let startedRuns = 0;
    const started = await runBackupWithFreshConfig(stale, {
      loadConfig: async () => ({ ...stale, copyOfConfigId: 'parent' }),
      startRun: async () => {
        startedRuns += 1;
      },
      log: () => undefined,
    });

    expect(started).toBe(false);
    expect(startedRuns).toBe(0);
  });
});
