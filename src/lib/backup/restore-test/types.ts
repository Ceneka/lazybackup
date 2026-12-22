/**
 * Result shape and small shared helpers for restore-test jobs.
 */

export type RestoreTestRunStatus = 'ok' | 'failed' | 'unavailable';

export type RestoreTestResultPayload = {
  kind: 'restore_test';
  ok: boolean;
  status: RestoreTestRunStatus;
  checkedAt: string;
  historyId: string | null;
  sourceType: string;
  summary: string;
  durationMs: number;
  engine?: string | null;
  image?: string | null;
  host?: 'local' | 'server' | 'none' | null;
  cancelled?: boolean;
  unavailableReason?: string | null;
  details?: Record<string, unknown>;
};

/**
 * Raised when the restore test cannot run on this deployment (no Docker,
 * unsupported destination, not enough temp space). Distinct from a failed
 * restore: the backup is not declared broken.
 */
export class RestoreTestUnavailableError extends Error {
  readonly reason: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options: { reason?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = 'RestoreTestUnavailableError';
    this.reason = options.reason ?? message;
    this.details = options.details;
  }
}

/** Request-level rejection (bad history row, unsupported source type, busy). */
export class RestoreTestRequestError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'RestoreTestRequestError';
    this.status = status;
  }
}

export function isRestoreTestResult(value: unknown): value is RestoreTestResultPayload {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value as { kind?: unknown }).kind === 'restore_test'
  );
}

export function formatCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value >= 1_000_000_000) {
    return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')} B`;
  }
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')} M`;
  }
  if (value >= 10_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, '')} K`;
  }
  return value.toLocaleString('en-US');
}

export function formatDurationSeconds(ms: number): string {
  const seconds = Math.max(0, ms) / 1000;
  if (seconds < 10) {
    return `${Math.round(seconds * 10) / 10} s`;
  }
  return `${Math.round(seconds)} s`;
}
