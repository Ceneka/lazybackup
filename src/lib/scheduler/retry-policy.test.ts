import { describe, expect, test } from 'bun:test'
import {
  DISK_PREFLIGHT_ENV,
  archiveAbortNeeds,
  formatDiskAbortMessage,
  type RunDiskPlan,
} from '@/lib/maintenance/run-disk-plan'
import {
  SCHEDULED_RETRY_BACKOFF_MS,
  decideScheduledRetry,
  isCancelledFailure,
  isNonRetryableFailure,
  normalizeRetryCount,
  type RetryDecisionInput,
} from './retry-policy'

function decide(over: Partial<RetryDecisionInput> = {}) {
  return decideScheduledRetry({
    retriesAllowed: 3,
    retriesUsed: 0,
    errorMessage: 'ssh: connection timed out',
    configState: 'runnable',
    newerRunStarted: false,
    ...over,
  })
}

describe('decideScheduledRetry', () => {
  test('retries transient failures with 5/15/45 min backoff', () => {
    expect(decide({ retriesUsed: 0 })).toEqual({
      retry: true,
      attempt: 1,
      delayMs: SCHEDULED_RETRY_BACKOFF_MS[0],
    })
    expect(decide({ retriesUsed: 1 })).toEqual({
      retry: true,
      attempt: 2,
      delayMs: SCHEDULED_RETRY_BACKOFF_MS[1],
    })
    expect(decide({ retriesUsed: 2 })).toEqual({
      retry: true,
      attempt: 3,
      delayMs: SCHEDULED_RETRY_BACKOFF_MS[2],
    })
  })

  test('does not retry a cancelled run', () => {
    expect(
      decide({ errorMessage: 'Cancelled by user after 30 minutes' })
    ).toEqual({ retry: false, reason: 'cancelled' })
    expect(decide({ errorMessage: 'Cancelled: timed out' })).toEqual({
      retry: false,
      reason: 'cancelled',
    })
    // Only the prefix counts.
    expect(decide({ errorMessage: 'ssh failed: Cancelled by peer' }).retry).toBe(
      true
    )
  })

  test('does not retry when retries are disabled or exhausted', () => {
    expect(decide({ retriesAllowed: 0 })).toEqual({
      retry: false,
      reason: 'retries-disabled',
    })
    expect(decide({ retriesAllowed: 1, retriesUsed: 1 })).toEqual({
      retry: false,
      reason: 'exhausted',
    })
    expect(decide({ retriesAllowed: 3, retriesUsed: 3 })).toEqual({
      retry: false,
      reason: 'exhausted',
    })
  })

  test('does not retry a disabled or deleted config', () => {
    expect(decide({ configState: 'disabled' })).toEqual({
      retry: false,
      reason: 'disabled',
    })
    expect(decide({ configState: 'deleted' })).toEqual({
      retry: false,
      reason: 'deleted',
    })
  })

  test('does not retry when a newer run already started', () => {
    expect(decide({ newerRunStarted: true })).toEqual({
      retry: false,
      reason: 'newer-run',
    })
  })

  test('does not retry failures older than the maximum retry age', () => {
    expect(
      decide({ failureAgeMs: 24 * 60 * 60 * 1000 + 1 })
    ).toEqual({ retry: false, reason: 'expired' })
    expect(
      decide({ failureAgeMs: 24 * 60 * 60 * 1000 - 1 }).retry
    ).toBe(true)
    expect(
      decide({ failureAgeMs: 2_000, maxRetryAgeMs: 1_000 })
    ).toEqual({ retry: false, reason: 'expired' })
  })

  test('does not retry configuration errors that need an edit', () => {
    const messages = [
      'Server "prod" is password-only; path transfers need an SSH key',
      'Server "prod" uses password login. Backups that move files over SSH need key authentication — open the server in Connections and use "Switch to SSH key".',
      'This server gives SSH access without a full shell (for example Hetzner Storage Box or rsync.net). LazyBackup cannot use it directly yet. Mount it on a machine (SSHFS or SMB) and use the mounted folder instead.',
      'Restore onto the target needs SSH key authentication',
      'Create an encryption key first (Settings → Encryption). Friend destinations always encrypt.',
      'Create an encryption key first (Settings → Encryption).',
      'Local destination must be under BACKUP_STORAGE_PATH (/backups). Set ALLOW_ARBITRARY_LOCAL_PATHS=true to override.',
      'Local destination path traversal is not allowed',
      'LazyBackup instance backups to Bro destinations require an archive passphrase',
      'Git repository is missing from backup configuration',
      'Failed to dump database app.db: SQLite snapshot failed: the newest data is in /data/app.db-wal, but a plain copy of /data/app.db would lose it. Install sqlite3 or python3 on that server (neither is available here).',
      'Failed to dump database app.db: SQLite snapshot failed: /data/app.db changed while it was being copied; a plain copy would be inconsistent. Install sqlite3 or python3 on that server for a consistent snapshot.',
    ]
    for (const errorMessage of messages) {
      expect(decide({ errorMessage })).toEqual({
        retry: false,
        reason: 'non-retryable',
      })
    }
  })

  test('is conservative for unknown errors', () => {
    expect(decide({ errorMessage: 'something unexpected happened' }).retry).toBe(
      true
    )
    expect(decide({ errorMessage: null }).retry).toBe(true)
    expect(decide({ errorMessage: undefined }).retry).toBe(true)
  })
})

describe('helpers', () => {
  test('isCancelledFailure matches the prefix only', () => {
    expect(isCancelledFailure('Cancelled')).toBe(true)
    expect(isCancelledFailure('  Cancelled by timeout')).toBe(true)
    expect(isCancelledFailure('cancelled')).toBe(false)
    expect(isCancelledFailure('Run cancelled')).toBe(false)
    expect(isCancelledFailure(null)).toBe(false)
  })

  test('isNonRetryableFailure ignores empty messages', () => {
    expect(isNonRetryableFailure(null)).toBe(false)
    expect(isNonRetryableFailure('')).toBe(false)
  })

  test('B2 non-normalized dedup destination path is not retried', () => {
    expect(
      isNonRetryableFailure(
        'Deduplicated storage requires a normalized destination path for server/S3 destinations (no empty, "." or ".." segments)'
      )
    ).toBe(true)
  })

  test('normalizeRetryCount clamps to 0..3', () => {
    expect(normalizeRetryCount(-2)).toBe(0)
    expect(normalizeRetryCount(2.9)).toBe(2)
    expect(normalizeRetryCount(9)).toBe(3)
    expect(normalizeRetryCount(Number.NaN)).toBe(0)
  })
})

describe('disk preflight aborts stay retryable', () => {
  // Another job's retention can free the space before the retry fires.
  const GIB = 1024 * 1024 * 1024
  const plans: RunDiskPlan[] = [
    { temp: 'stage', stage: 'archive', destination: 'archive' },
    { temp: 'stage', stage: 'dedup-stage', destination: 'dedup' },
    { temp: 'stage', stage: 'git', destination: 'archive' },
    { temp: 'stage', stage: 'instance', destination: 'archive' },
    { temp: 'stage', stage: 'linked-copy', destination: 'archive' },
  ]
  const targets = ['temp', 'destination', 'shared'] as const

  test('no abort message matches a non-retryable or cancelled pattern', () => {
    expect(DISK_PREFLIGHT_ENV).toBe('DISK_PREFLIGHT')
    for (const plan of plans) {
      const needs = archiveAbortNeeds(
        plan,
        { totalSize: 10 * GIB, artifactSize: 10 * GIB, artifactPath: '/backups/x.tar.gz' },
        { localDestination: true }
      )
      for (const target of targets) {
        const message = formatDiskAbortMessage(
          { target, path: '/var/lib/lazybackup/backups', freeBytes: GIB, needBytes: 20 * GIB },
          plan,
          needs
        )
        expect(isNonRetryableFailure(message)).toBe(false)
        expect(isCancelledFailure(message)).toBe(false)
        expect(decide({ errorMessage: message })).toEqual({
          retry: true,
          attempt: 1,
          delayMs: SCHEDULED_RETRY_BACKOFF_MS[0],
        })
      }
    }
  })
})
