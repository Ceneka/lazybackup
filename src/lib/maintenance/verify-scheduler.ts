/**
 * Scheduled verification of deduplicated destinations.
 *
 * Pattern of `overdue-alert.ts`: a pure planner + injected dependencies +
 * globalThis timers. First tick 15 min after boot (so startup work settles),
 * then hourly. Due configs are started one at a time up to the global job cap;
 * extra scheduled checks wait for the next tick.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory, verifyRuns } from '@/lib/db/schema';
import { peerSupportsObjectCheck } from '@/lib/peer/features';
import {
  readDedupVerifyIntervals,
  type DedupVerifyIntervals,
} from './verify-settings';

export const VERIFY_SCHEDULER_FIRST_DELAY_MS = 15 * 60 * 1000;
export const VERIFY_SCHEDULER_INTERVAL_MS = 60 * 60 * 1000;
export const VERIFY_MIN_ATTEMPT_GAP_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export type VerifySchedulerConfig = {
  id: string;
  name: string;
  enabled: boolean;
  enableDedup: boolean;
  destinationKind?: string | null;
  copyOfConfigId?: string | null;
  sourceType?: string | null;
  /** Per-backup scheduled restore test interval in days (null/0 = off). */
  restoreTestIntervalDays?: number | null;
  createdAt?: Date | string | null;
  /** Destination peer when destinationKind === 'peer' (capability gate). */
  destinationPeer?: { remoteFeatures?: string | null } | null;
};

export type VerifyRunSummary = {
  kind: 'verify' | 'repair' | 'restore_test';
  readData: boolean;
  status: string;
  startTime: Date | string;
  endTime: Date | string | null;
};

export type VerifySchedulerPlanItem = {
  configId: string;
  configName: string;
  readData: boolean;
};

export type VerifySchedulerPlanInput = {
  configs: readonly VerifySchedulerConfig[];
  runsByConfig: ReadonlyMap<string, readonly VerifyRunSummary[]>;
  /** Configs with at least one successful backup run. */
  configsWithSuccessfulRun: ReadonlySet<string>;
  now: Date;
  quickIntervalDays: number;
  deepIntervalDays: number;
};

function toMs(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function isVerifyDestinationSupported(destinationKind: string | null | undefined): boolean {
  const kind = destinationKind || 'local';
  return kind === 'local' || kind === 'server' || kind === 's3' || kind === 'peer';
}

function isFinishedCheck(status: string): boolean {
  return status === 'ok' || status === 'problems';
}

function latestBy(
  runs: readonly VerifyRunSummary[],
  pick: (run: VerifyRunSummary) => number | null
): number | null {
  let best: number | null = null;
  for (const run of runs) {
    const ms = pick(run);
    if (ms === null) continue;
    if (best === null || ms > best) best = ms;
  }
  return best;
}

function finishedEndMs(run: VerifyRunSummary): number | null {
  return toMs(run.endTime) ?? toMs(run.startTime);
}

/**
 * Pure due planner. Deep checks satisfy quick checks; a config never checked
 * becomes due once it has a successful run; a failed attempt cools down for
 * 24 h; any running/waiting verify or repair blocks new scheduled checks.
 */
export function planVerifyScheduler(input: VerifySchedulerPlanInput): VerifySchedulerPlanItem[] {
  if (input.quickIntervalDays <= 0 && input.deepIntervalDays <= 0) return [];
  const nowMs = input.now.getTime();
  const planned: Array<VerifySchedulerPlanItem & { dueSince: number }> = [];

  for (const config of input.configs) {
    if (!config.enabled || !config.enableDedup) continue;
    if (!isVerifyDestinationSupported(config.destinationKind)) continue;
    // A peer that has not announced object-check (old app or LazyBro not yet
    // polled) is skipped silently: no failed row, no alert.
    if (
      (config.destinationKind || 'local') === 'peer' &&
      !peerSupportsObjectCheck(config.destinationPeer)
    ) {
      continue;
    }
    if (!input.configsWithSuccessfulRun.has(config.id)) continue;

    const runs = input.runsByConfig.get(config.id) ?? [];
    if (runs.some((run) => run.status === 'running' || run.status === 'waiting')) {
      continue;
    }
    const verifyOnly = runs.filter((run) => run.kind === 'verify');
    const finished = verifyOnly.filter((run) => isFinishedCheck(run.status));
    const finishedAnyMs = latestBy(finished, finishedEndMs);
    const finishedDeepMs = latestBy(
      finished.filter((run) => run.readData),
      finishedEndMs
    );
    const lastAttemptMs = latestBy(verifyOnly, (run) => toMs(run.startTime));

    const dueFor = (
      lastFinishedMs: number | null,
      intervalDays: number
    ): boolean => {
      if (intervalDays <= 0) return false;
      if (lastAttemptMs !== null && nowMs - lastAttemptMs < VERIFY_MIN_ATTEMPT_GAP_MS) {
        return false;
      }
      if (lastFinishedMs === null) return true;
      return nowMs - lastFinishedMs > intervalDays * DAY_MS;
    };

    const deepDue = dueFor(finishedDeepMs, input.deepIntervalDays);
    const quickDue = dueFor(finishedAnyMs, input.quickIntervalDays);
    if (deepDue) {
      planned.push({
        configId: config.id,
        configName: config.name,
        readData: true,
        dueSince: finishedDeepMs ?? 0,
      });
    } else if (quickDue) {
      planned.push({
        configId: config.id,
        configName: config.name,
        readData: false,
        dueSince: finishedAnyMs ?? 0,
      });
    }
  }

  planned.sort((a, b) => a.dueSince - b.dueSince || a.configId.localeCompare(b.configId));
  return planned.map(({ configId, configName, readData }) => ({
    configId,
    configName,
    readData,
  }));
}

export type RestoreTestSchedulerPlanItem = {
  configId: string;
  configName: string;
};

export type RestoreTestSchedulerPlanInput = {
  configs: readonly VerifySchedulerConfig[];
  runsByConfig: ReadonlyMap<string, readonly VerifyRunSummary[]>;
  configsWithSuccessfulRun: ReadonlySet<string>;
  now: Date;
};

/**
 * Pure due planner for per-backup restore tests. A config opts in with
 * restoreTestIntervalDays > 0; only an `ok` test satisfies the interval, while
 * failures and `unavailable` outcomes retry after the 24 h attempt gap (same
 * as verify); any active verify/repair/restore-test row blocks a new test.
 * Bro Space peer destinations cannot be restore-tested and are skipped.
 */
export function planRestoreTestScheduler(
  input: RestoreTestSchedulerPlanInput
): RestoreTestSchedulerPlanItem[] {
  const nowMs = input.now.getTime();
  const planned: Array<RestoreTestSchedulerPlanItem & { dueSince: number }> = [];
  for (const config of input.configs) {
    if (!config.enabled) continue;
    if (config.sourceType === 'lazybackup_instance') continue;
    if ((config.destinationKind || 'local') === 'peer') continue;
    const intervalDays = config.restoreTestIntervalDays ?? 0;
    if (!Number.isInteger(intervalDays) || intervalDays <= 0 || intervalDays > 365) continue;
    if (!input.configsWithSuccessfulRun.has(config.id)) continue;
    const runs = input.runsByConfig.get(config.id) ?? [];
    if (runs.some((run) => run.status === 'running' || run.status === 'waiting')) {
      continue;
    }
    const restoreRuns = runs.filter((run) => run.kind === 'restore_test');
    const lastAttemptMs = latestBy(restoreRuns, (run) => toMs(run.startTime));
    if (lastAttemptMs !== null && nowMs - lastAttemptMs < VERIFY_MIN_ATTEMPT_GAP_MS) {
      continue;
    }
    const finishedMs = latestBy(
      restoreRuns.filter((run) => run.status === 'ok'),
      finishedEndMs
    );
    if (finishedMs !== null && nowMs - finishedMs <= intervalDays * DAY_MS) continue;
    planned.push({
      configId: config.id,
      configName: config.name,
      dueSince: finishedMs ?? 0,
    });
  }
  planned.sort((a, b) => a.dueSince - b.dueSince || a.configId.localeCompare(b.configId));
  return planned.map(({ configId, configName }) => ({ configId, configName }));
}

export type VerifySchedulerDependencies = {
  loadConfigs: () => Promise<VerifySchedulerConfig[]>;
  loadRuns: (
    configIds: readonly string[]
  ) => Promise<ReadonlyMap<string, VerifyRunSummary[]>>;
  loadSuccessfulConfigIds: (configIds: readonly string[]) => Promise<ReadonlySet<string>>;
  loadIntervals: () => Promise<DedupVerifyIntervals>;
  activeJobCount: () => number | Promise<number>;
  startJob: (configId: string, readData: boolean) => Promise<'started' | 'skipped'>;
  /** Global cap: at most one restore test at a time. */
  activeRestoreTestCount?: () => number | Promise<number>;
  startRestoreTestJob?: (configId: string) => Promise<'started' | 'skipped'>;
  now: () => Date;
  logError: (message: string, error?: unknown) => void;
};

async function defaultLoadConfigs(): Promise<VerifySchedulerConfig[]> {
  return db.query.backupConfigs.findMany({
    columns: {
      id: true,
      name: true,
      enabled: true,
      enableDedup: true,
      destinationKind: true,
      copyOfConfigId: true,
      sourceType: true,
      restoreTestIntervalDays: true,
      createdAt: true,
    },
    with: {
      destinationPeer: { columns: { remoteFeatures: true } },
    },
  }) as Promise<VerifySchedulerConfig[]>;
}

async function defaultLoadRuns(
  configIds: readonly string[]
): Promise<Map<string, VerifyRunSummary[]>> {
  const map = new Map<string, VerifyRunSummary[]>();
  if (configIds.length === 0) return map;
  const rows = await db
    .select({
      configId: verifyRuns.configId,
      kind: verifyRuns.kind,
      readData: verifyRuns.readData,
      status: verifyRuns.status,
      startTime: verifyRuns.startTime,
      endTime: verifyRuns.endTime,
    })
    .from(verifyRuns)
    .where(inArray(verifyRuns.configId, [...configIds]))
    .orderBy(desc(verifyRuns.startTime));
  for (const row of rows) {
    const list = map.get(row.configId) ?? [];
    list.push({
      kind: row.kind,
      readData: row.readData,
      status: row.status,
      startTime: row.startTime,
      endTime: row.endTime,
    });
    map.set(row.configId, list);
  }
  return map;
}

async function defaultLoadSuccessfulConfigIds(
  configIds: readonly string[]
): Promise<Set<string>> {
  if (configIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ configId: backupHistory.configId })
    .from(backupHistory)
    .where(
      and(
        inArray(backupHistory.configId, [...configIds]),
        eq(backupHistory.status, 'success')
      )
    );
  return new Set(rows.map((row) => row.configId));
}

function defaultDependencies(): VerifySchedulerDependencies {
  return {
    loadConfigs: defaultLoadConfigs,
    loadRuns: defaultLoadRuns,
    loadSuccessfulConfigIds: defaultLoadSuccessfulConfigIds,
    loadIntervals: () => readDedupVerifyIntervals(db),
    activeJobCount: async () => {
      const { activeVerifyJobCount } = await import('@/lib/backup/verify-runs');
      return activeVerifyJobCount();
    },
    activeRestoreTestCount: async () => {
      const { activeRestoreTestJobCount } = await import('@/lib/backup/verify-runs');
      return activeRestoreTestJobCount();
    },
    startRestoreTestJob: async (configId) => {
      const {
        VERIFY_TRIGGER_SCHEDULE,
        VerifyJobError,
        loadVerifyConfig,
        startRestoreTestJob,
      } = await import('@/lib/backup/verify-runs');
      const config = await loadVerifyConfig(configId);
      if (!config) return 'skipped';
      if (!config.enabled) return 'skipped';
      if (config.sourceType === 'lazybackup_instance') return 'skipped';
      if ((config.destinationKind || 'local') === 'peer') return 'skipped';
      if (
        !Number.isInteger(config.restoreTestIntervalDays ?? 0) ||
        (config.restoreTestIntervalDays ?? 0) <= 0
      ) {
        return 'skipped';
      }
      try {
        const job = await startRestoreTestJob({
          config,
          triggeredBy: VERIFY_TRIGGER_SCHEDULE,
        });
        void job.done.catch(() => {});
        return 'started';
      } catch (error) {
        if (error instanceof VerifyJobError) return 'skipped';
        throw error;
      }
    },
    startJob: async (configId, readData) => {
      const {
        DedupVerifyUnsupportedError,
        VERIFY_TRIGGER_SCHEDULE,
        VerifyAlreadyRunningError,
        loadVerifyConfig,
        startVerifyJob,
      } = await import('@/lib/backup/verify-runs');
      const config = await loadVerifyConfig(configId);
      if (!config) return 'skipped';
      if (!config.enabled || !config.enableDedup) return 'skipped';
      try {
        const job = await startVerifyJob({
          config,
          readData,
          triggeredBy: VERIFY_TRIGGER_SCHEDULE,
          manual: false,
        });
        void job.done.catch(() => {});
        return 'started';
      } catch (error) {
        if (
          error instanceof VerifyAlreadyRunningError ||
          error instanceof DedupVerifyUnsupportedError
        ) {
          return 'skipped';
        }
        throw error;
      }
    },
    now: () => new Date(),
    logError: (message, error) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    },
  };
}

export type VerifySchedulerTickResult = {
  started: number;
  skippedCapacity: number;
};

/**
 * One scheduler pass: plan due configs and start them one at a time while the
 * process has fewer than `MAX_CONCURRENT_VERIFY_JOBS` active jobs. Never throws.
 */
export async function runVerifySchedulerTick(
  overrides: Partial<VerifySchedulerDependencies> = {}
): Promise<VerifySchedulerTickResult> {
  const deps: VerifySchedulerDependencies = {
    ...defaultDependencies(),
    ...overrides,
  };

  try {
    const intervals = await deps.loadIntervals();
    const verifySchedulingOn = intervals.quickDays > 0 || intervals.deepDays > 0;
    const configs = await deps.loadConfigs();
    const configIds = configs.map((config) => config.id);
    const [runsByConfig, successful] = await Promise.all([
      deps.loadRuns(configIds),
      deps.loadSuccessfulConfigIds(configIds),
    ]);
    const plan = verifySchedulingOn
      ? planVerifyScheduler({
          configs,
          runsByConfig,
          configsWithSuccessfulRun: successful,
          now: deps.now(),
          quickIntervalDays: intervals.quickDays,
          deepIntervalDays: intervals.deepDays,
        })
      : [];
    const restorePlan = planRestoreTestScheduler({
      configs,
      runsByConfig,
      configsWithSuccessfulRun: successful,
      now: deps.now(),
    });

    let started = 0;
    let skippedCapacity = 0;
    for (let index = 0; index < plan.length; index += 1) {
      const item = plan[index]!;
      if ((await deps.activeJobCount()) >= 2) {
        skippedCapacity = plan.length - index;
        break;
      }
      try {
        const result = await deps.startJob(item.configId, item.readData);
        if (result === 'started') started += 1;
      } catch (error) {
        deps.logError(
          `Scheduled verification of "${item.configName}" failed to start:`,
          error
        );
      }
    }

    // Restore tests: at most one at a time; one start per tick.
    if (restorePlan.length > 20) restorePlan.length = 20;
    if (restorePlan.length > 0 && deps.startRestoreTestJob) {
      const activeRestore = deps.activeRestoreTestCount
        ? await deps.activeRestoreTestCount()
        : 0;
      if (activeRestore === 0) {
        for (const item of restorePlan) {
          try {
            const result = await deps.startRestoreTestJob(item.configId);
            if (result === 'started') {
              started += 1;
              break;
            }
          } catch (error) {
            deps.logError(
              `Scheduled restore test of "${item.configName}" failed to start:`,
              error
            );
          }
        }
      }
    }
    return { started, skippedCapacity };
  } catch (error) {
    deps.logError('Scheduled verification pass failed:', error);
    return { started: 0, skippedCapacity: 0 };
  }
}

type VerifySchedulerTimers = {
  timeout: ReturnType<typeof setTimeout> | null;
  interval: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
};

type GlobalWithVerifyScheduler = typeof globalThis & {
  __lazybackupVerifyScheduler?: VerifySchedulerTimers;
};

function schedulerState(): VerifySchedulerTimers {
  const g = globalThis as GlobalWithVerifyScheduler;
  g.__lazybackupVerifyScheduler ??= {
    timeout: null,
    interval: null,
    inFlight: false,
  };
  return g.__lazybackupVerifyScheduler;
}

function unrefTimer(timer: { unref?: () => void }): void {
  if (typeof timer.unref === 'function') timer.unref();
}

/** In-process verify scheduler: first tick 15 min after boot, then hourly. */
export function startVerifyScheduler(options?: {
  firstDelayMs?: number;
  intervalMs?: number;
  run?: () => Promise<unknown>;
}): void {
  const state = schedulerState();
  if (state.timeout || state.interval) return;

  const firstDelay = options?.firstDelayMs ?? VERIFY_SCHEDULER_FIRST_DELAY_MS;
  const interval = options?.intervalMs ?? VERIFY_SCHEDULER_INTERVAL_MS;

  const runSafely = () => {
    if (state.inFlight) return;
    state.inFlight = true;
    void Promise.resolve()
      .then(() => (options?.run ? options.run() : runVerifySchedulerTick()))
      .catch((error) => {
        console.error('❌ Scheduled verification pass failed:', error);
      })
      .finally(() => {
        state.inFlight = false;
      });
  };

  const timeout = setTimeout(() => {
    runSafely();
    state.interval = setInterval(runSafely, interval);
    unrefTimer(state.interval);
  }, firstDelay);
  unrefTimer(timeout);
  state.timeout = timeout;
}

/** Test/dev hook: stop both timers and allow a fresh start. */
export function stopVerifyScheduler(): void {
  const state = schedulerState();
  if (state.timeout) clearTimeout(state.timeout);
  if (state.interval) clearInterval(state.interval);
  state.timeout = null;
  state.interval = null;
  state.inFlight = false;
}
