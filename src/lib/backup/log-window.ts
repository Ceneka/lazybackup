export const DEFAULT_LOG_LIMIT = 4000;
export const MAX_LOG_LIMIT = 100000;

export function clampLogLimit(limit: number | null | undefined): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return DEFAULT_LOG_LIMIT;
  return Math.min(MAX_LOG_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function clampLogOffset(offset: number | null | undefined): number | undefined {
  if (offset === undefined || offset === null) return undefined;
  if (!Number.isFinite(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

export type LogWindowOptions = {
  logOffset?: number | null;
  logLimit?: number | null;
};

export type LogWindow = {
  logOutput: string | null;
  logStart: number;
  logTotalChars: number;
};

/**
 * Slice a log for an agent. Without logOffset, return the tail (where errors
 * are); with logOffset, return that slice from the start. `logStart` and
 * `logTotalChars` let the caller page through the rest.
 */
export function logWindow(
  log: string | null | undefined,
  opts?: LogWindowOptions
): LogWindow {
  const text = log ?? null;
  const total = text?.length ?? 0;
  if (!text || total === 0) {
    return { logOutput: text ? '' : null, logStart: 0, logTotalChars: total };
  }
  const limit = clampLogLimit(opts?.logLimit);
  const offset = clampLogOffset(opts?.logOffset);
  const start =
    offset !== undefined ? Math.min(offset, total) : Math.max(0, total - limit);
  const end = Math.min(total, start + limit);
  return {
    logOutput: text.slice(start, end),
    logStart: start,
    logTotalChars: total,
  };
}
