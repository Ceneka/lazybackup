/**
 * Settings that control the global scheduled-run queue and automatic retries.
 *
 * Pure helpers (no DB imports) so the settings API, the queue and tests can
 * share the exact defaults and validation rules.
 */

/** Max number of scheduled/catch-up/retry runs executing at once. */
export const MAX_CONCURRENT_RUNS_SETTING_KEY = 'maxConcurrentRuns'
export const DEFAULT_MAX_CONCURRENT_RUNS = 3
export const MIN_MAX_CONCURRENT_RUNS = 1
export const MAX_MAX_CONCURRENT_RUNS = 20

/** Number of automatic retries for a failed scheduled/catch-up run (0–3). */
export const SCHEDULED_RUN_RETRIES_SETTING_KEY = 'scheduledRunRetries'
export const DEFAULT_SCHEDULED_RUN_RETRIES = 1
export const MIN_SCHEDULED_RUN_RETRIES = 0
export const MAX_SCHEDULED_RUN_RETRIES = 3

function parseIntegerInRange(
  value: string | null | undefined,
  min: number,
  max: number,
  fallback: number
): number {
  if (value == null) return fallback
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return fallback
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isFinite(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback
}

/** Stored value → concurrency, falling back to the default when missing/invalid. */
export function parseMaxConcurrentRuns(value: string | null | undefined): number {
  return parseIntegerInRange(
    value,
    MIN_MAX_CONCURRENT_RUNS,
    MAX_MAX_CONCURRENT_RUNS,
    DEFAULT_MAX_CONCURRENT_RUNS
  )
}

/** Stored value → retry count, falling back to the default when missing/invalid. */
export function parseScheduledRunRetries(value: string | null | undefined): number {
  return parseIntegerInRange(
    value,
    MIN_SCHEDULED_RUN_RETRIES,
    MAX_SCHEDULED_RUN_RETRIES,
    DEFAULT_SCHEDULED_RUN_RETRIES
  )
}

function validateIntegerInRange(
  key: string,
  value: string,
  min: number,
  max: number
): string | null {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) {
    return `Invalid ${key}: use an integer from ${min} to ${max}.`
  }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return `Invalid ${key}: use an integer from ${min} to ${max}.`
  }
  return null
}

/** Validation for `POST /api/settings`; null means accepted. */
export function validateMaxConcurrentRuns(value: string): string | null {
  return validateIntegerInRange(
    MAX_CONCURRENT_RUNS_SETTING_KEY,
    value,
    MIN_MAX_CONCURRENT_RUNS,
    MAX_MAX_CONCURRENT_RUNS
  )
}

/** Validation for `POST /api/settings`; null means accepted. */
export function validateScheduledRunRetries(value: string): string | null {
  return validateIntegerInRange(
    SCHEDULED_RUN_RETRIES_SETTING_KEY,
    value,
    MIN_SCHEDULED_RUN_RETRIES,
    MAX_SCHEDULED_RUN_RETRIES
  )
}
