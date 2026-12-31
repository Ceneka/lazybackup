/**
 * Prometheus text exposition (format 0.0.4) for `GET /api/metrics`.
 *
 * Pure formatting: callers gather plain data (see `gather.ts`) and this module
 * turns it into the scrape body. No DB, clock or filesystem access here.
 */

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

export type BackupMetricsInput = {
  id: string
  name: string
  enabled: boolean
  overdue: boolean
  running: boolean
  /** Start of the most recent run (running included); null when never run. */
  lastRunAtMs: number | null
  /** Outcome of the most recent run; null while it is running or never ran. */
  lastRunSuccess: boolean | null
  /** Start of the most recent successful run; null when it never succeeded. */
  lastSuccessAtMs: number | null
  /** Start of the most recent successful restore test; null when never. */
  lastRestoreTestSuccessAtMs?: number | null
  /** Wall-clock seconds of the most recent completed run. */
  lastDurationSeconds: number | null
  /** Artifact size reported by the most recent completed run. */
  lastSizeBytes: number | null
  /** Whether the most recent completed run succeeded with warnings; null when none finished. */
  lastRunWarnings?: boolean | null
  runsSuccess: number
  runsFailed: number
}

export type MetricsSnapshot = {
  version: string
  backups: BackupMetricsInput[]
  /** Scheduled/catch-up/retry runs waiting for a concurrency slot. */
  queuedRuns: number
  /** Cached local storage total; null when no walk has finished yet. */
  storageBytes: number | null
  /** Start of the most recent successful restore; null when never restored. */
  lastRestoreSuccessAtMs: number | null
  /** Configs whose latest finished verification ended `problems`. */
  dedupVerifyProblems?: number | null
  /** End (or start) of the most recent successful verification; null when never. */
  lastVerifySuccessAtMs?: number | null
  /** Free/total bytes on the filesystem holding BACKUP_STORAGE_PATH (statfs). */
  storageFreeBytes?: number | null
  storageTotalBytes?: number | null
  /** Cached release check: true/false when warm, null when cold or disabled. */
  updateAvailable?: boolean | null
  /** Cached count of advisories affecting the running version; null when cold/disabled. */
  securityAdvisoriesAffecting?: number | null
}

type Sample = {
  labels: Record<string, string>
  value: number
}

type MetricFamily = {
  name: string
  help: string
  type: 'gauge' | 'counter'
  samples: Sample[]
}

/** Escape a label value per the exposition format: `\`, `"` and newline. */
export function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
}

/** HELP docstrings escape `\` and newlines (quotes stay literal). */
function escapeHelp(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

/** Format a sample value, including the special floats Prometheus accepts. */
export function formatPrometheusValue(value: number): string {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return '+Inf'
  if (value === -Infinity) return '-Inf'
  return String(value)
}

function labels(fields: Record<string, string>): string {
  const entries = Object.entries(fields)
  if (entries.length === 0) return ''
  const rendered = entries
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
    .join(',')
  return `{${rendered}}`
}

function backupLabels(backup: BackupMetricsInput): Record<string, string> {
  return { backup_id: backup.id, backup_name: backup.name }
}

/** Unix seconds from milliseconds; timestamps are whole seconds. */
function seconds(ms: number): number {
  return Math.floor(ms / 1000)
}

function family(
  name: string,
  help: string,
  type: MetricFamily['type'],
  samples: Sample[]
): MetricFamily {
  return { name, help, type, samples }
}

/**
 * Render a snapshot in Prometheus text exposition format 0.0.4.
 * Always ends with a newline; optional per-series values are simply omitted.
 */
export function renderPrometheusMetrics(snapshot: MetricsSnapshot): string {
  const backups = snapshot.backups

  const families: MetricFamily[] = [
    family(
      'lazybackup_info',
      'Build information for this LazyBackup instance.',
      'gauge',
      [{ labels: { version: snapshot.version }, value: 1 }]
    ),
    family(
      'lazybackup_queued_runs',
      'Scheduled, catch-up and retry runs waiting for a concurrency slot.',
      'gauge',
      [{ labels: {}, value: snapshot.queuedRuns }]
    ),
    family(
      'lazybackup_backup_enabled',
      'Whether the backup schedule is enabled (1) or paused (0).',
      'gauge',
      backups.map((b) => ({
        labels: backupLabels(b),
        value: b.enabled ? 1 : 0,
      }))
    ),
    family(
      'lazybackup_backup_overdue',
      'Whether the enabled backup is overdue for its schedule (1) or not (0).',
      'gauge',
      backups.map((b) => ({
        labels: backupLabels(b),
        value: b.overdue ? 1 : 0,
      }))
    ),
    family(
      'lazybackup_backup_running',
      'Whether a backup run is currently in progress (1) or not (0).',
      'gauge',
      backups.map((b) => ({
        labels: backupLabels(b),
        value: b.running ? 1 : 0,
      }))
    ),
    family(
      'lazybackup_backup_last_run_timestamp_seconds',
      'Unix timestamp of the most recent run start.',
      'gauge',
      backups
        .filter((b) => b.lastRunAtMs !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: seconds(b.lastRunAtMs as number),
        }))
    ),
    family(
      'lazybackup_backup_last_success_timestamp_seconds',
      'Unix timestamp of the most recent successful run start.',
      'gauge',
      backups
        .filter((b) => b.lastSuccessAtMs !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: seconds(b.lastSuccessAtMs as number),
        }))
    ),
    family(
      'lazybackup_last_restore_test_success_timestamp_seconds',
      'Unix timestamp of the most recent successful restore test start per backup.',
      'gauge',
      backups
        .filter((b) => (b.lastRestoreTestSuccessAtMs ?? null) !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: seconds(b.lastRestoreTestSuccessAtMs as number),
        }))
    ),
    family(
      'lazybackup_backup_last_run_success',
      'Outcome of the most recent run: 1 success, 0 failed. Omitted while running or never run.',
      'gauge',
      backups
        .filter((b) => b.lastRunSuccess !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: b.lastRunSuccess ? 1 : 0,
        }))
    ),
    family(
      'lazybackup_backup_last_run_warnings',
      'Whether the most recent completed run succeeded with warnings: 1 yes, 0 no. Omitted when no run has completed.',
      'gauge',
      backups
        .filter((b) => (b.lastRunWarnings ?? null) !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: b.lastRunWarnings ? 1 : 0,
        }))
    ),
    family(
      'lazybackup_backup_last_duration_seconds',
      'Wall-clock duration of the most recent completed run.',
      'gauge',
      backups
        .filter((b) => b.lastDurationSeconds !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: b.lastDurationSeconds as number,
        }))
    ),
    family(
      'lazybackup_backup_last_size_bytes',
      'Artifact size in bytes reported by the most recent completed run.',
      'gauge',
      backups
        .filter((b) => b.lastSizeBytes !== null)
        .map((b) => ({
          labels: backupLabels(b),
          value: b.lastSizeBytes as number,
        }))
    ),
    family(
      'lazybackup_backup_runs_total',
      'Completed runs by outcome since this instance was created.',
      'counter',
      backups.flatMap((b) => [
        {
          labels: { ...backupLabels(b), status: 'success' },
          value: b.runsSuccess,
        },
        {
          labels: { ...backupLabels(b), status: 'failed' },
          value: b.runsFailed,
        },
      ])
    ),
  ]

  if (snapshot.lastRestoreSuccessAtMs !== null) {
    families.push(
      family(
        'lazybackup_last_restore_success_timestamp_seconds',
        'Unix timestamp of the most recent successful restore. Missing when never restored.',
        'gauge',
        [{ labels: {}, value: seconds(snapshot.lastRestoreSuccessAtMs) }]
      )
    )
  }

  if (typeof snapshot.dedupVerifyProblems === 'number') {
    families.push(
      family(
        'lazybackup_dedup_verify_problems',
        'Number of deduplicated backups whose latest finished verification found problems.',
        'gauge',
        [{ labels: {}, value: snapshot.dedupVerifyProblems }]
      )
    )
  }

  if (typeof snapshot.lastVerifySuccessAtMs === 'number') {
    families.push(
      family(
        'lazybackup_last_verify_success_timestamp_seconds',
        'Unix timestamp of the most recent successful deduplicated storage verification. Missing when never verified successfully.',
        'gauge',
        [{ labels: {}, value: seconds(snapshot.lastVerifySuccessAtMs) }]
      )
    )
  }

  if (snapshot.storageBytes !== null) {
    families.push(
      family(
        'lazybackup_storage_bytes',
        'Total bytes in the cached local backup storage walk.',
        'gauge',
        [{ labels: {}, value: snapshot.storageBytes }]
      )
    )
  }

  if (typeof snapshot.storageFreeBytes === 'number') {
    families.push(
      family(
        'lazybackup_storage_free_bytes',
        'Bytes available to unprivileged writers on the backup storage filesystem.',
        'gauge',
        [{ labels: {}, value: snapshot.storageFreeBytes }]
      )
    )
  }

  if (typeof snapshot.storageTotalBytes === 'number' && snapshot.storageTotalBytes > 0) {
    families.push(
      family(
        'lazybackup_storage_total_bytes',
        'Total size of the backup storage filesystem.',
        'gauge',
        [{ labels: {}, value: snapshot.storageTotalBytes }]
      )
    )
  }

  if (typeof snapshot.updateAvailable === 'boolean') {
    families.push(
      family(
        'lazybackup_update_available',
        'Whether a newer stable release is available (1) or the running version is current (0), from the cached check.',
        'gauge',
        [{ labels: {}, value: snapshot.updateAvailable ? 1 : 0 }]
      )
    )
  }

  if (typeof snapshot.securityAdvisoriesAffecting === 'number') {
    families.push(
      family(
        'lazybackup_security_advisories_affecting',
        'Number of known security advisories affecting the running version, from the cached check.',
        'gauge',
        [{ labels: {}, value: snapshot.securityAdvisoriesAffecting }]
      )
    )
  }

  const lines: string[] = []
  for (const metric of families) {
    lines.push(`# HELP ${metric.name} ${escapeHelp(metric.help)}`)
    lines.push(`# TYPE ${metric.name} ${metric.type}`)
    for (const sample of metric.samples) {
      lines.push(
        `${metric.name}${labels(sample.labels)} ${formatPrometheusValue(sample.value)}`
      )
    }
  }
  return `${lines.join('\n')}\n`
}
