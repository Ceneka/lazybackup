/**
 * Failure notifications for deduplicated storage checks.
 *
 * - `backup.verify_failed` fires when a verification (or repair follow-up)
 *   ends `problems` and the damage signature differs from the previous finished
 *   check of the same backup. Repeating the same damage does not re-alert.
 * - A scheduled check that cannot complete (ends `failed`) alerts once when no
 *   completed check of that kind landed for 3x its interval.
 */
import { sendAlertReliably } from './alert-outbox';
import { createHash } from 'crypto';
import {
  buildRestoreTestFailedPayload,
  buildVerifyFailedPayload,
  loadFailureWebhookConfig,
  postFailureWebhook,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from '@/lib/notify/failure-webhook';
import {
  readDedupVerifyIntervals,
  type DedupVerifyIntervals,
} from '@/lib/maintenance/verify-settings';
import { db } from '@/lib/db';
import { settings, verifyRuns } from '@/lib/db/schema';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';

export const VERIFY_ALERT_STATE_KEY = 'dedupVerifyAlertState';

/** Stored errorMessage for verify/restore-test rows interrupted by a restart. */
export const INTERRUPTED_VERIFY_MESSAGE =
  'Interrupted: LazyBackup restarted while this verification was in progress.';

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseVerifyAlertState(
  raw: string | null | undefined
): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const state: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key && typeof value === 'string' && value.trim()) state[key] = value;
    }
    return state;
  } catch {
    return {};
  }
}

type VerifyIssueLike = { severity?: unknown; code?: unknown };
type VerifyDamageLike = {
  packs?: unknown;
  indexes?: unknown;
  truncated?: unknown;
};
type VerifyPayloadLike = {
  ok?: unknown;
  damage?: VerifyDamageLike | null;
  issues?: unknown;
};

/** The verify part of a stored result: a verify payload or `{ repair, verify }`. */
export function extractVerifyPayload(result: unknown): VerifyPayloadLike | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const record = result as Record<string, unknown>;
  const nested = record.verify;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return nested as VerifyPayloadLike;
  }
  if ('damage' in record || 'issues' in record) {
    return record as VerifyPayloadLike;
  }
  return null;
}

/**
 * Stable hash of sorted damaged packs/indexes and issue codes. Affected runs are
 * left out: every new backup that reuses a damaged pack would otherwise alert
 * again about damage that was already reported.
 */
export function verifyDamageSignature(result: unknown): string | null {
  const payload = extractVerifyPayload(result);
  if (!payload) return null;
  const damage =
    payload.damage && typeof payload.damage === 'object' ? payload.damage : {};
  const packs = Array.isArray(damage.packs)
    ? damage.packs.map((entry) => String(entry)).sort()
    : [];
  const indexes = Array.isArray(damage.indexes)
    ? damage.indexes.map((entry) => String(entry)).sort()
    : [];
  const issues = Array.isArray(payload.issues) ? payload.issues : [];
  const issueCodes = [
    ...new Set(
      issues
        .map((issue) => issue as VerifyIssueLike)
        .filter((issue) => issue && issue.severity === 'error')
        .map((issue) => String(issue.code ?? ''))
        .filter(Boolean)
    ),
  ].sort();
  return createHash('sha256')
    .update(
      JSON.stringify({
        packs,
        indexes,
        issueCodes,
      })
    )
    .digest('hex');
}

export function buildVerifyProblemsErrorMessage(input: {
  backupName?: string | null;
  readData?: boolean;
  result: unknown;
}): string {
  const payload = extractVerifyPayload(input.result);
  const issues = Array.isArray(payload?.issues) ? payload.issues : [];
  const errorIssues = issues
    .map((issue) => issue as Record<string, unknown>)
    .filter((issue) => issue && issue.severity === 'error');
  const summary = errorIssues
    .slice(0, 3)
    .map((issue) => String(issue.message ?? issue.code ?? 'problem'))
    .join('; ');
  const label = input.backupName ? `"${input.backupName}"` : 'backup';
  const kind = input.readData ? 'Deep verification' : 'Verification';
  const count = errorIssues.length;
  return `${kind} of ${label} found ${count} problem${count === 1 ? '' : 's'}${
    summary ? `: ${summary}` : ''
  }`;
}

async function loadAlertState(): Promise<Record<string, string>> {
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, VERIFY_ALERT_STATE_KEY),
  });
  return parseVerifyAlertState(row?.value);
}

async function saveAlertState(state: Record<string, string>): Promise<void> {
  const value = JSON.stringify(state);
  const existing = await db.query.settings.findFirst({
    where: eq(settings.key, VERIFY_ALERT_STATE_KEY),
  });
  if (existing) {
    if (existing.value === value) return;
    await db
      .update(settings)
      .set({ value, updatedAt: new Date() })
      .where(eq(settings.key, VERIFY_ALERT_STATE_KEY));
    return;
  }
  await db.insert(settings).values({
    id: nanoid(),
    key: VERIFY_ALERT_STATE_KEY,
    value,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

export type VerifyAlertOverrides = {
  loadWebhook?: () => Promise<FailureWebhookConfig | null>;
  send?: (
    config: FailureWebhookConfig,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>;
  logError?: (message: string, error?: unknown) => void;
  now?: () => Date;
};

function resolveAlertDeps(overrides: VerifyAlertOverrides = {}) {
  return {
    loadWebhook: overrides.loadWebhook ?? loadFailureWebhookConfig,
    send: overrides.send ?? ((config, payload) => sendAlertReliably(config, payload)),
    logError:
      overrides.logError ??
      ((message: string, error?: unknown) => {
        if (error === undefined) console.error(message);
        else console.error(message, error);
      }),
    now: overrides.now ?? (() => new Date()),
  };
}

/** Tests/older callers may inject the single-webhook seams. */
function usesLegacySeams(overrides: VerifyAlertOverrides): boolean {
  return Boolean(overrides.loadWebhook || overrides.send);
}

export type VerifyProblemsNotifyInput = {
  verifyRunId: string;
  configId: string;
  configName?: string | null;
  readData: boolean;
  status: string;
  result: unknown;
  endedAt?: Date;
};

/**
 * Send `backup.verify_failed` when a finished check ended `problems` and its
 * damage signature differs from the previous finished check. Never throws.
 */
export async function notifyVerifyProblems(
  input: VerifyProblemsNotifyInput,
  overrides: VerifyAlertOverrides = {}
): Promise<boolean> {
  try {
    if (input.status !== 'problems') return false;
    const signature = verifyDamageSignature(input.result);
    if (!signature) return false;

    const previous = await db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, input.configId),
        ne(verifyRuns.kind, 'restore_test'),
        ne(verifyRuns.id, input.verifyRunId),
        inArray(verifyRuns.status, ['ok', 'problems'])
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { result: true },
    });
    if (previous?.result) {
      try {
        const previousSignature = verifyDamageSignature(JSON.parse(previous.result));
        if (previousSignature === signature) return false;
      } catch {
        // Malformed previous result: treat as different damage.
      }
    }

    const deps = resolveAlertDeps(overrides);
    const legacy = usesLegacySeams(overrides);
    let webhook: FailureWebhookConfig | null = null;
    if (legacy) {
      webhook = await deps.loadWebhook();
      if (!webhook) return false;
    }
    const payload = buildVerifyFailedPayload({
      verifyId: input.verifyRunId,
      errorMessage: buildVerifyProblemsErrorMessage({
        backupName: input.configName,
        readData: input.readData,
        result: input.result,
      }),
      configId: input.configId,
      backupName: input.configName ?? null,
      endedAt: input.endedAt ?? deps.now(),
    });
    if (legacy) {
      const sent = await deps.send(webhook!, payload);
      if (!sent.ok) {
        deps.logError(
          `Verification failure webhook failed for backup "${input.configName ?? input.configId}": ${
            sent.error ?? 'unknown error'
          }`
        );
        return false;
      }
      return true;
    }
    const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher');
    const dispatched = await dispatchNotificationEvent(payload);
    if (!dispatched.configured) return false;
    if (!dispatched.ok) {
      deps.logError(
        `Verification failure webhook failed for backup "${input.configName ?? input.configId}": ${
          dispatched.error ?? 'unknown error'
        }`
      );
      return false;
    }
    return true;
  } catch (error) {
    const deps = resolveAlertDeps(overrides);
    deps.logError('Verification failure webhook notify error:', error);
    return false;
  }
}

export type RestoreTestFailureNotifyInput = {
  verifyRunId: string;
  configId: string;
  configName?: string | null;
  status: string;
  result: unknown;
  errorMessage?: string | null;
  cancelled?: boolean;
  endedAt?: Date;
};

/**
 * Send `backup.restore_test_failed` once per failing streak. Only a real
 * `ok` ends the streak; cancellations, `unavailable` outcomes and rows
 * interrupted by a restart neither alert nor break it.
 */
export async function notifyRestoreTestFailure(
  input: RestoreTestFailureNotifyInput,
  overrides: VerifyAlertOverrides = {}
): Promise<boolean> {
  try {
    if (input.status !== 'failed' || input.cancelled) return false;
    const result =
      input.result && typeof input.result === 'object'
        ? (input.result as { cancelled?: unknown; summary?: unknown })
        : null;
    if (result?.cancelled === true) return false;

    const previousRows = await db.query.verifyRuns.findMany({
      where: and(
        eq(verifyRuns.configId, input.configId),
        eq(verifyRuns.kind, 'restore_test'),
        ne(verifyRuns.id, input.verifyRunId),
        inArray(verifyRuns.status, ['ok', 'failed', 'unavailable'])
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { status: true, result: true, errorMessage: true },
      limit: 20,
    });
    for (const previous of previousRows) {
      if (previous.status === 'unavailable') continue;
      if (previous.status === 'ok') break;
      if (previous.status === 'failed') {
        if (previous.errorMessage === INTERRUPTED_VERIFY_MESSAGE) continue;
        let wasCancelled = false;
        try {
          const parsed = previous.result ? JSON.parse(previous.result) : null;
          wasCancelled =
            parsed &&
            typeof parsed === 'object' &&
            (parsed as { cancelled?: unknown }).cancelled === true;
        } catch {
          // Malformed previous result: treat as a real failure.
        }
        if (wasCancelled) continue;
        return false;
      }
    }

    const deps = resolveAlertDeps(overrides);
    const legacy = usesLegacySeams(overrides);
    let webhook: FailureWebhookConfig | null = null;
    if (legacy) {
      webhook = await deps.loadWebhook();
      if (!webhook) return false;
    }
    const label = input.configName ? `"${input.configName}"` : 'backup';
    const summary =
      typeof result?.summary === 'string' && result.summary.trim()
        ? result.summary.trim()
        : input.errorMessage?.trim() || 'the restore test failed';
    const payload = buildRestoreTestFailedPayload({
      verifyId: input.verifyRunId,
      errorMessage: `Restore test of ${label} failed: ${summary}`,
      configId: input.configId,
      backupName: input.configName ?? null,
      endedAt: input.endedAt ?? deps.now(),
    });
    if (legacy) {
      const sent = await deps.send(webhook!, payload);
      if (!sent.ok) {
        deps.logError(
          `Restore test failure webhook failed for backup "${input.configName ?? input.configId}": ${
            sent.error ?? 'unknown error'
          }`
        );
        return false;
      }
      return true;
    }
    const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher');
    const dispatched = await dispatchNotificationEvent(payload);
    if (!dispatched.configured) return false;
    if (!dispatched.ok) {
      deps.logError(
        `Restore test failure webhook failed for backup "${input.configName ?? input.configId}": ${
          dispatched.error ?? 'unknown error'
        }`
      );
      return false;
    }
    return true;
  } catch (error) {
    const deps = resolveAlertDeps(overrides);
    deps.logError('Restore test failure webhook notify error:', error);
    return false;
  }
}

export type StaleScheduledFailureNotifyInput = {
  verifyRunId: string;
  configId: string;
  configName?: string | null;
  kind: 'verify' | 'repair';
  readData: boolean;
  triggeredBy: string | null;
  status: string;
  errorMessage?: string | null;
  endedAt?: Date;
};

/**
 * A scheduled check that keeps failing (never reaches ok/problems) alerts once
 * once no completed check of that kind landed for 3x its interval. Never throws.
 */
export async function notifyStaleScheduledVerificationFailure(
  input: StaleScheduledFailureNotifyInput,
  overrides: VerifyAlertOverrides = {}
): Promise<boolean> {
  try {
    if (input.kind !== 'verify') return false;
    if (input.triggeredBy !== 'schedule') return false;
    if (input.status !== 'failed') return false;

    const deps = resolveAlertDeps(overrides);
    const now = deps.now();
    let intervals: DedupVerifyIntervals;
    try {
      intervals = await readDedupVerifyIntervals(db);
    } catch {
      return false;
    }
    const intervalDays = input.readData ? intervals.deepDays : intervals.quickDays;
    if (intervalDays <= 0) return false;

    const previous = await db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, input.configId),
        eq(verifyRuns.kind, 'verify'),
        inArray(verifyRuns.status, ['ok', 'problems']),
        ne(verifyRuns.id, input.verifyRunId),
        ...(input.readData ? [eq(verifyRuns.readData, true)] : [])
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { startTime: true, endTime: true },
    });
    const reference = previous
      ? new Date(previous.endTime ?? previous.startTime).toISOString()
      : 'never';
    if (
      previous &&
      now.getTime() - new Date(previous.endTime ?? previous.startTime).getTime() <
        3 * intervalDays * DAY_MS
    ) {
      return false;
    }

    const state = await loadAlertState();
    if (state[input.configId] === reference) return false;

    const legacy = usesLegacySeams(overrides);
    let webhook: FailureWebhookConfig | null = null;
    if (legacy) {
      webhook = await deps.loadWebhook();
      if (!webhook) return false;
    }
    const label = input.configName ? `"${input.configName}"` : 'backup';
    const lastError = input.errorMessage?.trim() ? ` (last error: ${input.errorMessage.trim()})` : '';
    const payload = buildVerifyFailedPayload({
      verifyId: input.verifyRunId,
      errorMessage: `Scheduled ${input.readData ? 'deep ' : ''}verification of ${label} has not completed for ${3 * intervalDays} days${lastError}`,
      configId: input.configId,
      backupName: input.configName ?? null,
      endedAt: input.endedAt ?? now,
    });
    // Not stored for resending: an unsent alert leaves the state unmarked, so
    // the next failed check sends a fresh one.
    let sent: { ok: boolean; error?: string }
    if (legacy) {
      sent = await (overrides.send ?? postFailureWebhook)(webhook!, payload);
    } else {
      const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher');
      const dispatched = await dispatchNotificationEvent(payload, { outbox: false });
      if (!dispatched.configured) return false;
      sent = dispatched;
    }
    if (!sent.ok) {
      deps.logError(
        `Verification failure webhook failed for backup "${input.configName ?? input.configId}": ${
          sent.error ?? 'unknown error'
        }`
      );
      return false;
    }
    await saveAlertState({ ...state, [input.configId]: reference });
    return true;
  } catch (error) {
    const deps = resolveAlertDeps(overrides);
    deps.logError('Scheduled verification failure alert error:', error);
    return false;
  }
}
