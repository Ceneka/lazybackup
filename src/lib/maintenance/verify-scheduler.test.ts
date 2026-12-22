import { describe, expect, test } from 'bun:test';
import {
  planVerifyScheduler,
  runVerifySchedulerTick,
  startVerifyScheduler,
  stopVerifyScheduler,
  type VerifyRunSummary,
  type VerifySchedulerConfig,
} from './verify-scheduler';
import { parseDedupVerifyIntervalDays, validateDedupVerifySetting } from './verify-settings';

const NOW = new Date('2026-12-22T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function config(overrides: Partial<VerifySchedulerConfig> = {}): VerifySchedulerConfig {
  return {
    id: 'cfg-1',
    name: 'Daily DB',
    enabled: true,
    enableDedup: true,
    destinationKind: 'local',
    copyOfConfigId: null,
    createdAt: new Date(NOW.getTime() - 60 * DAY).toISOString(),
    ...overrides,
  };
}

function run(overrides: Partial<VerifyRunSummary> = {}): VerifyRunSummary {
  return {
    kind: 'verify',
    readData: false,
    status: 'ok',
    startTime: new Date(NOW.getTime() - 2 * DAY),
    endTime: new Date(NOW.getTime() - 2 * DAY + 60_000),
    ...overrides,
  };
}

function plan(input: {
  configs?: VerifySchedulerConfig[];
  runs?: VerifyRunSummary[];
  successful?: string[];
  quick?: number;
  deep?: number;
}) {
  return planVerifyScheduler({
    configs: input.configs ?? [config()],
    runsByConfig: new Map([['cfg-1', input.runs ?? []]]),
    configsWithSuccessfulRun: new Set(input.successful ?? ['cfg-1']),
    now: NOW,
    quickIntervalDays: input.quick ?? 7,
    deepIntervalDays: input.deep ?? 0,
  });
}

describe('planVerifyScheduler', () => {
  test('does nothing when both intervals are off', () => {
    expect(plan({ quick: 0, deep: 0 })).toEqual([]);
  });

  test('filters disabled, non-dedup, unsupported and never-succeeded configs', () => {
    const configs = [
      config({ id: 'off', enabled: false }),
      config({ id: 'plain', enableDedup: false }),
      config({ id: 'peer', destinationKind: 'peer' }),
      config({ id: 'never', enableDedup: true }),
      config({ id: 'due', name: 'Due local' }),
    ];
    const planned = plan({
      configs,
      successful: ['off', 'plain', 'peer', 'due'],
    });
    expect(planned).toEqual([{ configId: 'due', configName: 'Due local', readData: false }]);
  });

  test('never checked is due once there is a successful run; recent finished is not due', () => {
    expect(plan({ runs: [] })).toHaveLength(1);
    expect(plan({ runs: [run({ endTime: new Date(NOW.getTime() - 2 * DAY) })] })).toEqual([]);
    const due = plan({ runs: [run({ endTime: new Date(NOW.getTime() - 8 * DAY) })] });
    expect(due).toHaveLength(1);
    expect(due[0]?.readData).toBe(false);
  });

  test('a deep check satisfies the quick schedule and deep interval picks a deep check', () => {
    const deepRecent = run({
      readData: true,
      endTime: new Date(NOW.getTime() - 2 * DAY),
    });
    expect(plan({ runs: [deepRecent], quick: 7, deep: 0 })).toEqual([]);

    const deepOld = run({
      readData: true,
      endTime: new Date(NOW.getTime() - 10 * DAY),
      startTime: new Date(NOW.getTime() - 10 * DAY),
    });
    const quickRecent = run({
      endTime: new Date(NOW.getTime() - 1 * DAY),
      startTime: new Date(NOW.getTime() - 1 * DAY),
    });
    const planned = plan({ runs: [deepOld, quickRecent], quick: 7, deep: 7 });
    expect(planned).toEqual([
      { configId: 'cfg-1', configName: 'Daily DB', readData: true },
    ]);
  });

  test('a failed attempt cools down for 24h and running/waiting blocks scheduling', () => {
    const failedRecently = run({
      status: 'failed',
      startTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000),
      endTime: new Date(NOW.getTime() - 12 * 60 * 60 * 1000 + 1000),
    });
    expect(plan({ runs: [failedRecently] })).toEqual([]);

    const failedLongAgo = run({
      status: 'failed',
      startTime: new Date(NOW.getTime() - 25 * 60 * 60 * 1000),
      endTime: new Date(NOW.getTime() - 25 * 60 * 60 * 1000 + 1000),
    });
    expect(plan({ runs: [failedLongAgo] })).toHaveLength(1);

    expect(plan({ runs: [run({ status: 'running', endTime: null })] })).toEqual([]);
    expect(plan({ runs: [run({ status: 'waiting', endTime: null, kind: 'repair' })] })).toEqual([]);
  });

  test('peers are scheduled only once they advertise object-check; peers without it skip silently', () => {
    const supported = config({
      id: 'peer-ok',
      name: 'Peer backup',
      destinationKind: 'peer',
      destinationPeer: { remoteFeatures: JSON.stringify(['object-check']) },
    });
    const unsupported = config({
      id: 'peer-old',
      name: 'Old friend',
      destinationKind: 'peer',
      destinationPeer: { remoteFeatures: null },
    });
    const planned = plan({
      configs: [supported, unsupported],
      successful: ['peer-ok', 'peer-old'],
    });
    expect(planned).toEqual([
      { configId: 'peer-ok', configName: 'Peer backup', readData: false },
    ]);
    // Waiting rows block scheduled peer verification too.
    expect(
      planVerifyScheduler({
        configs: [supported],
        runsByConfig: new Map([
          ['peer-ok', [run({ status: 'waiting', endTime: null })]],
        ]),
        configsWithSuccessfulRun: new Set(['peer-ok']),
        now: NOW,
        quickIntervalDays: 7,
        deepIntervalDays: 0,
      })
    ).toEqual([]);
  });

  test('disabled configs with old checks are skipped', () => {
    const planned = plan({
      configs: [config({ enabled: false })],
      runs: [],
    });
    expect(planned).toEqual([]);
  });
});

describe('runVerifySchedulerTick', () => {
  function baseDeps(overrides: Record<string, unknown> = {}) {
    const configs = [1, 2, 3].map((n) =>
      config({ id: `cfg-${n}`, name: `Backup ${n}` })
    );
    const started: Array<{ id: string; readData: boolean }> = [];
    return {
      started,
      deps: {
        loadConfigs: async () => configs,
        loadRuns: async () => new Map<string, VerifyRunSummary[]>(),
        loadSuccessfulConfigIds: async () => new Set(configs.map((c) => c.id)),
        loadIntervals: async () => ({ quickDays: 7, deepDays: 0 }),
        activeJobCount: () => started.length,
        startJob: async (id: string, readData: boolean) => {
          started.push({ id, readData });
          return 'started' as const;
        },
        now: () => NOW,
        logError: () => {},
        ...overrides,
      },
    };
  }

  test('starts due configs one at a time up to the cap and leaves the rest for next tick', async () => {
    const { deps, started } = baseDeps();
    const result = await runVerifySchedulerTick(deps);
    expect(started).toHaveLength(2);
    expect(started.map((item) => item.id)).toEqual(['cfg-1', 'cfg-2']);
    expect(result).toEqual({ started: 2, skippedCapacity: 1 });
  });

  test('skips when scheduling is off or a job fails to start', async () => {
    const off = baseDeps({ loadIntervals: async () => ({ quickDays: 0, deepDays: 0 }) });
    expect(await runVerifySchedulerTick(off.deps)).toEqual({
      started: 0,
      skippedCapacity: 0,
    });
    expect(off.started).toHaveLength(0);

    const errors: string[] = [];
    const failing = baseDeps({
      activeJobCount: () => 0,
      startJob: async (id: string) => {
        if (id === 'cfg-1') throw new Error('boom');
        return 'started' as const;
      },
      logError: (message: string) => errors.push(message),
    });
    const result = await runVerifySchedulerTick(failing.deps);
    expect(result.started).toBe(2);
    expect(errors.length).toBe(1);
  });

  test('timers run the injected pass on the first delay and stop cleanly', async () => {
    stopVerifyScheduler();
    let calls = 0;
    startVerifyScheduler({
      firstDelayMs: 5,
      intervalMs: 60_000,
      run: async () => {
        calls += 1;
      },
    });
    const deadline = Date.now() + 2000;
    while (calls === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls).toBe(1);
    stopVerifyScheduler();
  });
});

describe('verify interval settings', () => {
  test('parses defaults and validates bounds', () => {
    expect(parseDedupVerifyIntervalDays('dedupVerifyIntervalDays', null)).toBe(7);
    expect(parseDedupVerifyIntervalDays('dedupDeepVerifyIntervalDays', null)).toBe(0);
    expect(parseDedupVerifyIntervalDays('dedupVerifyIntervalDays', '0')).toBe(0);
    expect(parseDedupVerifyIntervalDays('dedupVerifyIntervalDays', 'bad')).toBe(7);
    expect(validateDedupVerifySetting('dedupVerifyIntervalDays', '365')).toBeNull();
    expect(validateDedupVerifySetting('dedupVerifyIntervalDays', '366')).toMatch(/365/);
    expect(validateDedupVerifySetting('dedupDeepVerifyIntervalDays', '-1')).toMatch(/whole number/);
    expect(validateDedupVerifySetting('dedupDeepVerifyIntervalDays', 'abc')).toMatch(/whole number/);
  });
});
