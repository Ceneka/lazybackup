/**
 * Pure retry decision for failed scheduled/catch-up/retry runs.
 *
 * Retries are deliberately conservative: transient failures (network, SSH,
 * provider hiccups) retry, while configuration errors that cannot fix
 * themselves (password-only endpoints, missing age key, invalid local path)
 * do not. Cancelled runs never retry (a user/agent stopped them deliberately).
 */

import type { RunQueueReason } from './run-queue'
import { MAX_SCHEDULED_RUN_RETRIES } from './run-settings'

/** Backoff before retry 1, 2 and 3: 5, 15 and 45 minutes. */
export const SCHEDULED_RETRY_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  45 * 60_000,
] as const

/**
 * A failure older than this is not retried after a restart: a long outage
 * should not resurrect ancient retry chains (resolve as exhausted + alert).
 */
export const MAX_SCHEDULED_RETRY_AGE_MS = 24 * 60 * 60 * 1000

export type ScheduledRunReason = Extract<
  RunQueueReason,
  'schedule' | 'catch-up' | 'retry'
>

export type RetryBlockReason =
  | 'retries-disabled'
  | 'exhausted'
  | 'cancelled'
  | 'disabled'
  | 'deleted'
  | 'newer-run'
  | 'expired'
  | 'non-retryable'

export type RetryDecision =
  | { retry: true; attempt: number; delayMs: number }
  | { retry: false; reason: RetryBlockReason }

export type RetryConfigState = 'runnable' | 'disabled' | 'deleted'

export type RetryDecisionInput = {
  /** `scheduledRunRetries` setting (0–3). */
  retriesAllowed: number
  /** Retries already performed in this failure chain (0 = the original run). */
  retriesUsed: number
  errorMessage?: string | null
  configState?: RetryConfigState
  /** Another run of this config already started after the failed one. */
  newerRunStarted?: boolean
  /** Age of the failed attempt (used when resuming persisted chains). */
  failureAgeMs?: number
  /** Maximum age allowed for a resumed retry (default 24 h). */
  maxRetryAgeMs?: number
}

/**
 * A run cancelled by a user/agent (or timed out) is terminal. Another agent
 * writes errors prefixed with `Cancelled`.
 */
export function isCancelledFailure(message?: string | null): boolean {
  if (!message) return false
  return /^Cancelled\b/.test(message.trimStart())
}

/**
 * Configuration/validation failures that a retry cannot repair. Be
 * conservative here: a pattern only belongs in this list when the failure is
 * produced before any transfer by a rule the operator must change.
 */
const NON_RETRYABLE_PATTERNS: RegExp[] = [
  // Password-only SSH endpoints cannot move artifacts (assert-transfer-keys).
  /password[- ]only/i,
  /password login/i,
  /need key authentication/i,
  /needs an SSH key/i,
  /needs SSH key/i,
  // SSH storage without a real shell (Storage Box, rsync.net).
  /gives SSH access without a full shell/i,
  // Missing age key / forced encryption with no vault key.
  /create an encryption key first/i,
  /encryption is required for this backup/i,
  // Local destination rules (local-paths).
  /local destination must be under BACKUP_STORAGE_PATH/i,
  /local destination path traversal is not allowed/i,
  // SQLite WAL/journal backup without sqlite3 or python3 on the source.
  /Install sqlite3 or python3/i,
  // Config shape errors that only an edit can fix.
  /normalized destination path/i,
  /requires? an archive passphrase/i,
  /git repository is missing from backup configuration/i,
  /git repository backups require a git source/i,
  /git sources only support git repository/i,
  /backup configuration with id .* not found/i,
]

export function isNonRetryableFailure(message?: string | null): boolean {
  if (!message) return false
  return NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(message))
}

/** Clamp a stored retry count to the supported range. */
export function normalizeRetryCount(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(Math.trunc(value), 0), MAX_SCHEDULED_RUN_RETRIES)
}

/**
 * Decide whether a failed scheduled run should be retried.
 *
 * Order: removed/disabled configs first (nothing to retry), then disabled
 * retries and exhausted chains, then cancellation and newer runs, then
 * non-retryable configuration errors. Anything else retries (transient
 * failures are the common case).
 */
export function decideScheduledRetry(input: RetryDecisionInput): RetryDecision {
  const allowed = normalizeRetryCount(input.retriesAllowed)

  if (input.configState === 'deleted') return { retry: false, reason: 'deleted' }
  if (input.configState === 'disabled') return { retry: false, reason: 'disabled' }
  if (allowed <= 0) return { retry: false, reason: 'retries-disabled' }

  const used = Math.max(0, Math.trunc(input.retriesUsed))
  if (used >= allowed) return { retry: false, reason: 'exhausted' }

  if (isCancelledFailure(input.errorMessage)) {
    return { retry: false, reason: 'cancelled' }
  }
  if (input.newerRunStarted) return { retry: false, reason: 'newer-run' }
  const maxAge = input.maxRetryAgeMs ?? MAX_SCHEDULED_RETRY_AGE_MS
  if (
    input.failureAgeMs !== undefined &&
    Number.isFinite(input.failureAgeMs) &&
    input.failureAgeMs > maxAge
  ) {
    return { retry: false, reason: 'expired' }
  }
  if (isNonRetryableFailure(input.errorMessage)) {
    return { retry: false, reason: 'non-retryable' }
  }

  const attempt = used + 1
  const delayMs =
    SCHEDULED_RETRY_BACKOFF_MS[
      Math.min(attempt - 1, SCHEDULED_RETRY_BACKOFF_MS.length - 1)
    ]
  return { retry: true, attempt, delayMs }
}
