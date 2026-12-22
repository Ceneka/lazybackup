import { describe, expect, test } from 'bun:test';
import {
  planRestoreTestScheduler,
  runVerifySchedulerTick,
  type VerifyRunSummary,
  type VerifySchedulerConfig,
} from './verify-scheduler';

const NOW = new Date('2026-12-22T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function config(overrides: Partial<VerifySchedulerConfig> = {}): VerifySchedulerConfig {
  return {
    id: 'cfg-1',
    name: 'Nightly DB',
    enabled: true,
    enableDedup: false,
    destinationKind: 'local',
    copyOfConfigId: null,
    sourceType: 'database',
    restoreTestIntervalDays: 7,
    createdAt: new Date(NOW.getTime() - 60 * DAY).toISOString(),
    ...overrides,
  };
}

function run(overrides: Partial<VerifyRunSummary> = {}): VerifyRunSummary {
  return {
    kind: 'restore_test',
    readData: false,
    status: 'ok',
    startTime: new Date(NOW.getTime() - 10 * DAY),
    endTime: new Date(NOW.getTime() - 10 * DAY + 60_000),
    ...overrides,
  };
}

describe('planRestoreTestScheduler', () => {
  test('skips configs without an interval, disabled configs and instance backups', () => {
    const configs = [
      config({ id: 'off', restoreTestIntervalDays: null }),
      config({ id: 'zero', restoreTestIntervalDays: 0 }),
      config({ id: 'disabled', enabled: false }),
      config({ id: 'instance', sourceType: 'lazybackup_instance' }),
      config({ id: 'never-run' }),
      config({ id: 'due' }),
    ];
    const planned = planRestoreTestScheduler({
      configs,
      runsByConfig: new Map(),
      configsWithSuccessfulRun: new Set(configs.map((c) => c.id).filter((id) => id !== 'never-run')),
      now: NOW,
    });
    expect(planned).toEqual([{ configId: 'due', configName: 'Nightly DB' }]);
  });

  test('only an ok test satisfies the interval; unavailable and failed retry after 24h', () => {
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [run({ endTime: new Date(NOW.getTime() - 2 * DAY) })]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [run({ endTime: new Date(NOW.getTime() - 8 * DAY) })]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toHaveLength(1);

    const unavailableOld = run({
      status: 'unavailable',
      startTime: new Date(NOW.getTime() - 2 * DAY),
      endTime: new Date(NOW.getTime() - 2 * DAY + 1000),
    });
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [unavailableOld]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toHaveLength(1);

    const unavailableRecent = run({
      status: 'unavailable',
      startTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000),
      endTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000 + 1000),
    });
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [unavailableRecent]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);

    const failedRecent = run({
      status: 'failed',
      startTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000),
      endTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000 + 1000),
    });
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [failedRecent]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);

    const failedOld = run({
      status: 'failed',
      startTime: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      endTime: new Date(NOW.getTime() - 25 * 60 * 60 * 1000 + 1000),
    });
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [failedOld]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toHaveLength(1);

    // A recent ok still satisfies the interval even if an unavailable retry
    // followed it, as long as the 24h attempt gap has passed.
    const okOld = run({
      startTime: new Date(NOW.getTime() - 8 * DAY),
      endTime: new Date(NOW.getTime() - 8 * DAY + 1000),
    });
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [okOld, unavailableOld]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toHaveLength(1);
  });

  test('skips Bro Space peer destinations', () => {
    expect(
      planRestoreTestScheduler({
        configs: [config({ destinationKind: 'peer' })],
        runsByConfig: new Map(),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);
  });

  test('any active verify/repair/restore-test row blocks scheduling', () => {
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([['cfg-1', [run({ status: 'running', endTime: null })]]]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);
    expect(
      planRestoreTestScheduler({
        configs: [config()],
        runsByConfig: new Map([
          ['cfg-1', [run({ kind: 'verify', status: 'waiting', endTime: null })]],
        ]),
        configsWithSuccessfulRun: new Set(['cfg-1']),
        now: NOW,
      })
    ).toEqual([]);
  });
});

describe('runVerifySchedulerTick restore tests', () => {
  function baseDeps(overrides: Record<string, unknown> = {}) {
    const configs = [
      config({ id: 'cfg-1', name: 'DB one' }),
      config({ id: 'cfg-2', name: 'DB two' }),
    ];
    const startedRestoreTests: string[] = [];
    return {
      startedRestoreTests,
      deps: {
        loadConfigs: async () => configs,
        loadRuns: async () => new Map<string, VerifyRunSummary[]>(),
        loadSuccessfulConfigIds: async () => new Set(configs.map((c) => c.id)),
        loadIntervals: async () => ({ quickDays: 0, deepDays: 0 }),
        activeJobCount: () => 0,
        activeRestoreTestCount: () => 0,
        startJob: async () => 'started' as const,
        startRestoreTestJob: async (id: string) => {
          startedRestoreTests.push(id);
          return 'started' as const;
        },
        now: () => NOW,
        logError: () => {},
        ...overrides,
      },
    };
  }

  test('starts restore tests even when global dedup verify scheduling is off, at most one per tick', async () => {
    const { deps, startedRestoreTests } = baseDeps();
    const result = await runVerifySchedulerTick(deps as never);
    expect(result.started).toBe(1);
    expect(startedRestoreTests).toEqual(['cfg-1']);
  });

  test('does not start while another restore test is active', async () => {
    const { deps, startedRestoreTests } = baseDeps({
      activeRestoreTestCount: () => 1,
    });
    const result = await runVerifySchedulerTick(deps as never);
    expect(result.started).toBe(0);
    expect(startedRestoreTests).toEqual([]);
  });

  test('a failed start is logged and the next due config is tried', async () => {
    const errors: string[] = [];
    const started: string[] = [];
    const { deps } = baseDeps({
      startRestoreTestJob: async (id: string) => {
        if (id === 'cfg-1') throw new Error('boom');
        started.push(id);
        return 'started' as const;
      },
      logError: (message: string) => errors.push(message),
    });
    const result = await runVerifySchedulerTick(deps as never);
    expect(result.started).toBe(1);
    expect(started).toEqual(['cfg-2']);
    expect(errors).toHaveLength(1);
  });
});
