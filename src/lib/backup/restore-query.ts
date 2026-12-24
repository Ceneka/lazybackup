import { parseRestoreTargetSummary } from '@/lib/backup/restore-target-summary';
import { getPendingRestoreResult, type PendingRestoreResult } from '@/lib/backup/restore-runs';
import { db } from '@/lib/db';
import { restoreRuns } from '@/lib/db/schema';
import { getLiveLogSnapshot } from '@/lib/events/run-live-log';
import { logWindow, type LogWindowOptions } from '@/lib/backup/log-window';
import { and, desc, eq } from 'drizzle-orm';

export const DEFAULT_RESTORE_LIMIT = 50;
export const MAX_RESTORE_LIMIT = 200;

export type RestoreRunRow = typeof restoreRuns.$inferSelect;

export function parseRestoreListLimit(
  raw: string | number | null | undefined
): number {
  const parsed =
    typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_RESTORE_LIMIT;
  return Math.min(parsed, MAX_RESTORE_LIMIT);
}

export async function listRestoreRuns(filters: {
  configId?: string | null;
  historyId?: string | null;
  limit?: string | number | null;
}) {
  const configId = filters.configId?.trim() || null;
  const historyId = filters.historyId?.trim() || null;
  const limit = parseRestoreListLimit(filters.limit);

  const conditions = [];
  if (configId) conditions.push(eq(restoreRuns.configId, configId));
  if (historyId) conditions.push(eq(restoreRuns.historyId, historyId));

  const rows = await db.query.restoreRuns.findMany({
    where: conditions.length > 0 ? and(...conditions) : undefined,
    orderBy: [desc(restoreRuns.startTime), desc(restoreRuns.id)],
    limit,
    columns: {
      id: true,
      historyId: true,
      configId: true,
      sourceType: true,
      targetSummary: true,
      startTime: true,
      endTime: true,
      status: true,
      errorMessage: true,
      triggeredBy: true,
    },
  });

  return {
    restores: rows.map(({ targetSummary, ...row }) => ({
      ...row,
      target: parseRestoreTargetSummary(targetSummary),
    })),
    limit,
  };
}

export type RestoreDetailResult =
  | { kind: 'pending'; payload: PendingRestoreResult }
  | { kind: 'found'; payload: Record<string, unknown> }
  | { kind: 'notFound' };

/**
 * One restore attempt including its capped log (and live log while running).
 * Without logOpts returns the full REST payload; with logOpts also slices the
 * log and adds `logStart` / `logTotalChars`.
 */
export async function loadRestoreDetail(
  id: string,
  logOpts?: LogWindowOptions
): Promise<RestoreDetailResult> {
  const row = await db.query.restoreRuns.findFirst({
    where: eq(restoreRuns.id, id),
  });
  if (!row) {
    // A still-pending Bro recall dropped its placeholder row; report the
    // remembered waiting outcome (TTL 1 h) as if it were a row.
    const pending = getPendingRestoreResult(id);
    if (pending) return { kind: 'pending', payload: pending };
    return { kind: 'notFound' };
  }

  const { targetSummary, ...rest } = row;
  const live =
    row.status === 'running' ? getLiveLogSnapshot('restore', id) : null;
  const payload: Record<string, unknown> = {
    ...rest,
    ...(live
      ? { logOutput: live.log, liveLog: true, livePhase: live.phase }
      : {}),
    target: parseRestoreTargetSummary(targetSummary),
  };

  if (logOpts) {
    const sourceLog = live ? live.log : row.logOutput;
    Object.assign(payload, logWindow(sourceLog, logOpts));
  }
  return { kind: 'found', payload };
}
