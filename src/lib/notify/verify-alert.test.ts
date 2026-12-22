import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import * as realDb from '@/lib/db';
import * as schema from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import {
  buildVerifyFailedPayload,
  payloadToTags,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from './failure-webhook';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lb-verify-alert-'));
const previousDatabaseUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${path.join(root, 'data.db')}`;
const client = createClient({ url: process.env.DATABASE_URL, timeout: 5000 });
const testDb = drizzle(client, { schema });
const realDbExports = { ...realDb };
mock.module('@/lib/db', () => ({ db: testDb }));

const { runMigration } = await import('@/lib/db/migrate');
const { backupConfigs, settings, verifyRuns } = schema;
const {
  INTERRUPTED_VERIFY_MESSAGE,
  buildVerifyProblemsErrorMessage,
  notifyStaleScheduledVerificationFailure,
  notifyRestoreTestFailure,
  notifyVerifyProblems,
  parseVerifyAlertState,
  verifyDamageSignature,
} = await import('./verify-alert');

beforeAll(async () => {
  await runMigration();
});

beforeEach(async () => {
  await testDb.delete(verifyRuns);
  await testDb.delete(settings);
  await testDb.delete(backupConfigs);
});

afterEach(() => {});

afterAll(async () => {
  mock.module('@/lib/db', () => realDbExports);
  if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousDatabaseUrl;
  client.close();
  await fs.rm(root, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-22T12:00:00.000Z');

function verifyResult(overrides: Record<string, unknown> = {}) {
  const pack = (overrides.pack as string | undefined) ?? 'a'.repeat(64);
  const issueCode = (overrides.issueCode as string | undefined) ?? 'pack-corrupt';
  return {
    ok: false,
    readData: true,
    label: 'local',
    manifests: { count: 1, references: 2 },
    indexes: { count: 1 },
    packs: { count: 1, bytes: 100, orphans: 0 },
    chunks: { live: 2, missing: 0 },
    issues: [
      {
        severity: 'error',
        code: issueCode,
        message: 'pack is corrupt',
        object: pack,
      },
    ],
    errorCount: 1,
    warningCount: 0,
    damage: {
      packs: [pack],
      indexes: [],
      truncated: false,
      manifests: [
        { relPath: 'db.sql.gz.chunks.json', missingChunks: 0, damagedChunks: 1 },
      ],
    },
  };
}

function webhookConfig(): FailureWebhookConfig {
  return {
    url: 'https://hooks.example.com/verify',
    method: 'POST',
    headersRaw: '',
    bodyTemplate: '',
  };
}

async function ensureConfig(configId: string) {
  const existing = await testDb.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
    columns: { id: true },
  });
  if (existing) return;
  await testDb.insert(backupConfigs).values({
    id: configId,
    name: `Backup ${configId}`,
    sourceKind: 'local',
    sourceType: 'path',
    sourcePath: '/srv/data',
    destinationKind: 'local',
    destinationPath: `/backups/${configId}`,
    schedule: '0 2 * * *',
    enabled: true,
    enableDedup: true,
  });
}

function insertRun(values: {
  id: string;
  configId: string;
  kind?: 'verify' | 'repair' | 'restore_test';
  readData?: boolean;
  status: 'ok' | 'problems' | 'failed' | 'running' | 'waiting' | 'unavailable';
  startTime: Date;
  endTime?: Date | null;
  result?: unknown;
  triggeredBy?: string;
  errorMessage?: string | null;
}) {
  return ensureConfig(values.configId).then(() =>
    testDb.insert(verifyRuns).values({
      id: values.id,
      configId: values.configId,
      kind: values.kind ?? 'verify',
      readData: values.readData ?? false,
      startTime: values.startTime,
      endTime: values.endTime ?? values.startTime,
      status: values.status,
      result: values.result === undefined ? null : JSON.stringify(values.result),
      errorMessage: values.errorMessage ?? null,
      triggeredBy: values.triggeredBy ?? 'session',
    })
  );
}

describe('verify damage signature', () => {
  test('is stable for the same damage and differs for a new pack or issue code', () => {
    const a = verifyResult();
    const b = verifyResult();
    expect(verifyDamageSignature(a)).toBe(verifyDamageSignature(b));
    expect(verifyDamageSignature(verifyResult({ pack: 'b'.repeat(64) }))).not.toBe(
      verifyDamageSignature(a)
    );
    expect(verifyDamageSignature(verifyResult({ issueCode: 'chunk-corrupt' }))).not.toBe(
      verifyDamageSignature(a)
    );
  });

  test('extracts the verify payload from a repair result', () => {
    const verify = verifyResult();
    const repair = { repair: { checkedPacks: 1 }, verify };
    expect(verifyDamageSignature(repair)).toBe(verifyDamageSignature(verify));
  });

  test('builds a verify_failed payload with its own title', () => {
    const payload = buildVerifyFailedPayload({
      verifyId: 'v1',
      errorMessage: 'Verification of "Daily" found 1 problem',
      configId: 'cfg-1',
      backupName: 'Daily',
      endedAt: NOW,
    });
    expect(payload).toEqual({
      event: 'backup.verify_failed',
      backupName: 'Daily',
      configId: 'cfg-1',
      historyId: 'v1',
      errorMessage: 'Verification of "Daily" found 1 problem',
      endedAt: NOW.toISOString(),
    });
    expect(payloadToTags(payload).title).toBe('Backup verification found problems');
    expect(
      buildVerifyProblemsErrorMessage({
        backupName: 'Daily',
        readData: true,
        result: verifyResult(),
      })
    ).toContain('Deep verification of "Daily" found 1 problem');
  });
});

describe('notifyVerifyProblems dedupe', () => {
  async function runNotify(
    verifyRunId: string,
    configId: string,
    result: unknown,
    status = 'problems'
  ) {
    const sent: BackupFailedPayload[] = [];
    const ok = await notifyVerifyProblems(
      {
        verifyRunId,
        configId,
        configName: 'Daily',
        readData: true,
        status,
        result,
        endedAt: NOW,
      },
      {
        loadWebhook: async () => webhookConfig(),
        send: async (_config, payload) => {
          sent.push(payload);
          return { ok: true };
        },
        now: () => NOW,
        logError: () => {},
      }
    );
    return { ok, sent };
  }

  test('alerts once per damage signature, re-alerts when damage changes or after an ok check', async () => {
    const configId = 'cfg-alert';
    const first = await runNotify('v1', configId, verifyResult());
    expect(first.ok).toBe(true);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]?.event).toBe('backup.verify_failed');
    expect(first.sent[0]?.configId).toBe(configId);
    expect(first.sent[0]?.historyId).toBe('v1');

    await insertRun({
      id: 'v1',
      configId,
      status: 'problems',
      startTime: new Date(NOW.getTime() - 60_000),
      result: verifyResult(),
    });
    await insertRun({
      id: 'v2',
      configId,
      status: 'problems',
      startTime: NOW,
      result: verifyResult(),
    });
    const same = await runNotify('v2', configId, verifyResult());
    expect(same.ok).toBe(false);
    expect(same.sent).toHaveLength(0);

    const changed = verifyResult({ pack: 'c'.repeat(64) });
    await insertRun({
      id: 'v3',
      configId,
      status: 'problems',
      startTime: new Date(NOW.getTime() + 60_000),
      result: changed,
    });
    const diff = await runNotify('v3', configId, changed);
    expect(diff.ok).toBe(true);
    expect(diff.sent).toHaveLength(1);

    // After an ok check, the same damage is new again.
    await insertRun({
      id: 'v4',
      configId,
      status: 'ok',
      startTime: new Date(NOW.getTime() + 120_000),
      endTime: new Date(NOW.getTime() + 180_000),
      result: {
        ok: true,
        issues: [],
        damage: { packs: [], indexes: [], manifests: [], truncated: false },
      },
    });
    const afterOk = await runNotify('v5', configId, verifyResult());
    expect(afterOk.ok).toBe(true);
    expect(afterOk.sent).toHaveLength(1);
  });

  test('never alerts for ok or failed checks or when no webhook is configured', async () => {
    const configId = 'cfg-quiet';
    const ok = await runNotify('v1', configId, verifyResult(), 'ok');
    expect(ok.ok).toBe(false);
    const failed = await runNotify('v2', configId, verifyResult(), 'failed');
    expect(failed.ok).toBe(false);

    const noWebhook = await notifyVerifyProblems(
      {
        verifyRunId: 'v3',
        configId,
        configName: 'Daily',
        readData: false,
        status: 'problems',
        result: verifyResult(),
        endedAt: NOW,
      },
      { loadWebhook: async () => null, send: async () => ({ ok: true }) }
    );
    expect(noWebhook).toBe(false);
  });
});

describe('notifyVerifyProblems after a repair', () => {
  test('uses the verify payload of a repair OK as the previous check', async () => {
    const configId = 'cfg-repair-ok';
    const damage = verifyResult();
    await insertRun({
      id: 'v-old',
      configId,
      status: 'problems',
      startTime: new Date(NOW.getTime() - 120_000),
      result: damage,
    });
    await insertRun({
      id: 'r-ok',
      configId,
      kind: 'repair',
      status: 'ok',
      startTime: new Date(NOW.getTime() - 60_000),
      result: {
        repair: { checkedPacks: 1 },
        verify: {
          ok: true,
          readData: false,
          issues: [],
          errorCount: 0,
          warningCount: 0,
          damage: { packs: [], indexes: [], manifests: [], truncated: false },
        },
      },
    });
    const sent: BackupFailedPayload[] = [];
    const ok = await notifyVerifyProblems(
      {
        verifyRunId: 'v-new',
        configId,
        configName: 'Daily',
        readData: true,
        status: 'problems',
        result: damage,
        endedAt: NOW,
      },
      {
        loadWebhook: async () => webhookConfig(),
        send: async (_config, payload) => {
          sent.push(payload);
          return { ok: true };
        },
        now: () => NOW,
        logError: () => {},
      }
    );
    expect(ok).toBe(true);
    expect(sent).toHaveLength(1);
  });
});

describe('notifyStaleScheduledVerificationFailure', () => {
  async function runStale(input: {
    verifyRunId: string;
    configId: string;
    readData?: boolean;
    triggeredBy?: string | null;
    status?: string;
    errorMessage?: string | null;
  }) {
    const sent: BackupFailedPayload[] = [];
    const ok = await notifyStaleScheduledVerificationFailure(
      {
        verifyRunId: input.verifyRunId,
        configId: input.configId,
        configName: 'Daily',
        kind: 'verify',
        readData: input.readData ?? false,
        triggeredBy: input.triggeredBy ?? 'schedule',
        status: input.status ?? 'failed',
        errorMessage: input.errorMessage ?? 'destination unreachable',
        endedAt: NOW,
      },
      {
        loadWebhook: async () => webhookConfig(),
        send: async (_config, payload) => {
          sent.push(payload);
          return { ok: true };
        },
        now: () => NOW,
        logError: () => {},
      }
    );
    return { ok, sent };
  }

  test('alerts once when no completed check landed for 3x the interval', async () => {
    const configId = 'cfg-stale';
    const quickKey = 'dedupVerifyIntervalDays';
    await testDb.insert(settings).values({
      id: 's-quick',
      key: quickKey,
      value: '7',
      createdAt: NOW,
      updatedAt: NOW,
    });

    // Never completed: first failed scheduled check alerts once.
    const first = await runStale({
      verifyRunId: 'v1',
      configId,
    });
    expect(first.ok).toBe(true);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]?.event).toBe('backup.verify_failed');
    expect(first.sent[0]?.errorMessage).toContain('has not completed for 21 days');
    const again = await runStale({ verifyRunId: 'v2', configId });
    expect(again.ok).toBe(false);
    expect(again.sent).toHaveLength(0);

    const stateRow = await testDb.query.settings.findFirst({
      where: eq(settings.key, 'dedupVerifyAlertState'),
    });
    expect(parseVerifyAlertState(stateRow?.value)[configId]).toBe('never');
  });

  test('does not alert while a recent completed check exists or when not scheduled', async () => {
    const configId = 'cfg-recent';
    await testDb.insert(settings).values({
      id: 's-quick-2',
      key: 'dedupVerifyIntervalDays',
      value: '7',
      createdAt: NOW,
      updatedAt: NOW,
    });
    await insertRun({
      id: 'ok-recent',
      configId,
      status: 'ok',
      startTime: new Date(NOW.getTime() - 2 * DAY),
      endTime: new Date(NOW.getTime() - 2 * DAY + 1000),
      result: { ok: true },
    });
    expect((await runStale({ verifyRunId: 'v3', configId })).ok).toBe(false);

    // Manual failures never alert.
    const configId2 = 'cfg-manual';
    expect(
      (await runStale({ verifyRunId: 'v4', configId: configId2, triggeredBy: 'session' })).ok
    ).toBe(false);
  });

  test('alerts when the last completed check is older than 3x the interval', async () => {
    const configId = 'cfg-old';
    await testDb.insert(settings).values({
      id: 's-quick-3',
      key: 'dedupVerifyIntervalDays',
      value: '7',
      createdAt: NOW,
      updatedAt: NOW,
    });
    await insertRun({
      id: 'ok-old',
      configId,
      status: 'ok',
      startTime: new Date(NOW.getTime() - 25 * DAY),
      endTime: new Date(NOW.getTime() - 25 * DAY + 1000),
      result: { ok: true },
    });
    const result = await runStale({ verifyRunId: 'v5', configId });
    expect(result.ok).toBe(true);
    expect(result.sent).toHaveLength(1);
  });
});

describe('notifyRestoreTestFailure', () => {
  function restoreResult(overrides: Record<string, unknown> = {}) {
    return {
      kind: 'restore_test',
      ok: false,
      status: 'failed',
      summary: 'Restore test failed: container exited',
      ...overrides,
    };
  }

  async function notify(input: {
    verifyRunId: string;
    configId: string;
    status?: string;
    result?: unknown;
    errorMessage?: string | null;
    cancelled?: boolean;
  }) {
    const sent: BackupFailedPayload[] = [];
    const ok = await notifyRestoreTestFailure(
      {
        verifyRunId: input.verifyRunId,
        configId: input.configId,
        configName: 'Nightly DB',
        status: input.status ?? 'failed',
        result: input.result ?? restoreResult(),
        errorMessage: input.errorMessage ?? 'container exited',
        cancelled: input.cancelled,
        endedAt: NOW,
      },
      {
        loadWebhook: async () => webhookConfig(),
        send: async (_config, payload) => {
          sent.push(payload);
          return { ok: true };
        },
        now: () => NOW,
        logError: () => {},
      }
    );
    return { ok, sent };
  }

  test('alerts once per failing streak with backup.restore_test_failed', async () => {
    const configId = 'cfg-rt-alert';
    const first = await notify({ verifyRunId: 'rt1', configId });
    expect(first.ok).toBe(true);
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]?.event).toBe('backup.restore_test_failed');
    expect(first.sent[0]?.errorMessage).toContain('Nightly DB');
    expect(payloadToTags(first.sent[0]!).title).toBe('Backup restore test failed');

    await insertRun({
      id: 'rt1',
      configId,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 60_000),
      result: restoreResult(),
    });
    await insertRun({
      id: 'rt2',
      configId,
      kind: 'restore_test',
      status: 'failed',
      startTime: NOW,
      result: restoreResult(),
    });
    const second = await notify({ verifyRunId: 'rt2', configId });
    expect(second.ok).toBe(false);
    expect(second.sent).toHaveLength(0);

    // An ok or unavailable result ends the streak; the next failure alerts.
    await insertRun({
      id: 'rt3',
      configId,
      kind: 'restore_test',
      status: 'ok',
      startTime: new Date(NOW.getTime() + 60_000),
      result: restoreResult({ ok: true, status: 'ok' }),
    });
    await insertRun({
      id: 'rt4',
      configId,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() + 120_000),
      result: restoreResult(),
    });
    const afterOk = await notify({ verifyRunId: 'rt4', configId });
    expect(afterOk.ok).toBe(true);
    expect(afterOk.sent).toHaveLength(1);
  });

  test('never alerts for cancellations or unavailable outcomes; skipped rows do not break a streak', async () => {
    const configId = 'cfg-rt-cancel';
    const cancelled = await notify({
      verifyRunId: 'rtc1',
      configId,
      result: restoreResult({ cancelled: true, summary: 'Restore test was cancelled' }),
      cancelled: true,
    });
    expect(cancelled.ok).toBe(false);
    expect(cancelled.sent).toHaveLength(0);

    const unavailable = await notify({
      verifyRunId: 'rtu1',
      configId,
      status: 'unavailable',
      result: restoreResult({ status: 'unavailable', ok: false }),
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.sent).toHaveLength(0);

    // A failed run followed by a cancelled run is still one streak.
    await insertRun({
      id: 'rtf1',
      configId,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 120_000),
      result: restoreResult(),
    });
    await insertRun({
      id: 'rtc2',
      configId,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 60_000),
      result: restoreResult({ cancelled: true }),
    });
    const again = await notify({ verifyRunId: 'rtf2', configId });
    expect(again.ok).toBe(false);
    expect(again.sent).toHaveLength(0);

    // An unavailable row in the middle of a failing streak neither alerts nor
    // ends the streak (so the next real failure does not alert a second time).
    const unavailableConfig = 'cfg-rt-unavailable-streak';
    await insertRun({
      id: 'rtf3',
      configId: unavailableConfig,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 120_000),
      result: restoreResult(),
    });
    await insertRun({
      id: 'rtu2',
      configId: unavailableConfig,
      kind: 'restore_test',
      status: 'unavailable',
      startTime: new Date(NOW.getTime() - 60_000),
      result: restoreResult({ status: 'unavailable', ok: false }),
    });
    const afterUnavailable = await notify({
      verifyRunId: 'rtf4',
      configId: unavailableConfig,
    });
    expect(afterUnavailable.ok).toBe(false);
    expect(afterUnavailable.sent).toHaveLength(0);

    // A row interrupted by a restart is ignored the same way.
    const interruptedConfig = 'cfg-rt-interrupted-streak';
    await insertRun({
      id: 'rtf5',
      configId: interruptedConfig,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 120_000),
      result: restoreResult(),
    });
    await insertRun({
      id: 'rti1',
      configId: interruptedConfig,
      kind: 'restore_test',
      status: 'failed',
      startTime: new Date(NOW.getTime() - 60_000),
      result: null,
      errorMessage: INTERRUPTED_VERIFY_MESSAGE,
    });
    const afterInterrupted = await notify({
      verifyRunId: 'rtf6',
      configId: interruptedConfig,
    });
    expect(afterInterrupted.ok).toBe(false);
    expect(afterInterrupted.sent).toHaveLength(0);
  });
});
