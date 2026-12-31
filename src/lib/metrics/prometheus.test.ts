import { describe, expect, test } from 'bun:test'
import {
  escapeLabelValue,
  formatPrometheusValue,
  renderPrometheusMetrics,
  type BackupMetricsInput,
  type MetricsSnapshot,
} from './prometheus'

function backup(over: Partial<BackupMetricsInput> = {}): BackupMetricsInput {
  return {
    id: 'cfg-1',
    name: 'Nightly',
    enabled: true,
    overdue: false,
    running: false,
    lastRunAtMs: Date.UTC(2026, 0, 2, 3, 4, 5),
    lastRunSuccess: true,
    lastSuccessAtMs: Date.UTC(2026, 0, 2, 2, 0, 0),
    lastDurationSeconds: 61.5,
    lastSizeBytes: 1024,
    runsSuccess: 4,
    runsFailed: 1,
    ...over,
  }
}

function render(over: Partial<MetricsSnapshot> = {}): string {
  return renderPrometheusMetrics({
    version: '0.7.0',
    backups: [backup()],
    queuedRuns: 0,
    storageBytes: null,
    lastRestoreSuccessAtMs: null,
    ...over,
  })
}

describe('escapeLabelValue', () => {
  test('escapes backslash, double quote and newline', () => {
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd')
  })

  test('leaves ordinary labels untouched', () => {
    expect(escapeLabelValue('prod-nightly (eu)')).toBe('prod-nightly (eu)')
  })
})

describe('formatPrometheusValue', () => {
  test('formats integers and fractional seconds', () => {
    expect(formatPrometheusValue(1)).toBe('1')
    expect(formatPrometheusValue(61.5)).toBe('61.5')
  })

  test('formats special floats the exposition format understands', () => {
    expect(formatPrometheusValue(Number.NaN)).toBe('NaN')
    expect(formatPrometheusValue(Infinity)).toBe('+Inf')
    expect(formatPrometheusValue(-Infinity)).toBe('-Inf')
  })
})

describe('renderPrometheusMetrics', () => {
  test('starts with HELP/TYPE metadata and a versioned info gauge', () => {
    const body = render()
    expect(body).toStartWith('# HELP lazybackup_info ')
    expect(body).toContain('# TYPE lazybackup_info gauge')
    expect(body).toContain('lazybackup_info{version="0.7.0"} 1')
    expect(body.endsWith('\n')).toBe(true)
  })

  test('renders per-backup gauges, timestamps and counters', () => {
    const b = backup()
    const body = render()
    const run = Math.floor((b.lastRunAtMs as number) / 1000)
    const success = Math.floor((b.lastSuccessAtMs as number) / 1000)

    expect(body).toContain(
      'lazybackup_backup_enabled{backup_id="cfg-1",backup_name="Nightly"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_overdue{backup_id="cfg-1",backup_name="Nightly"} 0'
    )
    expect(body).toContain(
      'lazybackup_backup_running{backup_id="cfg-1",backup_name="Nightly"} 0'
    )
    expect(body).toContain(
      `lazybackup_backup_last_run_timestamp_seconds{backup_id="cfg-1",backup_name="Nightly"} ${run}`
    )
    expect(body).toContain(
      `lazybackup_backup_last_success_timestamp_seconds{backup_id="cfg-1",backup_name="Nightly"} ${success}`
    )
    expect(body).toContain(
      'lazybackup_backup_last_run_success{backup_id="cfg-1",backup_name="Nightly"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_last_duration_seconds{backup_id="cfg-1",backup_name="Nightly"} 61.5'
    )
    expect(body).toContain(
      'lazybackup_backup_last_size_bytes{backup_id="cfg-1",backup_name="Nightly"} 1024'
    )

    expect(body).toContain('# TYPE lazybackup_backup_runs_total counter')
    expect(body).toContain(
      'lazybackup_backup_runs_total{backup_id="cfg-1",backup_name="Nightly",status="success"} 4'
    )
    expect(body).toContain(
      'lazybackup_backup_runs_total{backup_id="cfg-1",backup_name="Nightly",status="failed"} 1'
    )
  })

  test('renders dedup verification gauges when provided', () => {
    const body = render({
      dedupVerifyProblems: 2,
      lastVerifySuccessAtMs: Date.UTC(2026, 0, 5, 4, 3, 2),
    })
    expect(body).toContain('# TYPE lazybackup_dedup_verify_problems gauge')
    expect(body).toContain('lazybackup_dedup_verify_problems 2')
    expect(body).toContain(
      `lazybackup_last_verify_success_timestamp_seconds ${Math.floor(
        Date.UTC(2026, 0, 5, 4, 3, 2) / 1000
      )}`
    )
    expect(render()).not.toContain('lazybackup_dedup_verify_problems')
    expect(render()).not.toContain('lazybackup_last_verify_success_timestamp_seconds')
  })

  test('rebuilds the latest successful restore timestamp per scrape', () => {
    const body = render({
      lastRestoreSuccessAtMs: Date.UTC(2026, 0, 4, 0, 0, 0),
    })
    expect(body).toContain(
      `lazybackup_last_restore_success_timestamp_seconds ${Math.floor(
        Date.UTC(2026, 0, 4, 0, 0, 0) / 1000
      )}`
    )
  })

  test('renders the per-backup restore test success timestamp', () => {
    const at = Date.UTC(2026, 0, 6, 5, 4, 3)
    const body = render({
      backups: [backup({ lastRestoreTestSuccessAtMs: at })],
    })
    expect(body).toContain(
      '# TYPE lazybackup_last_restore_test_success_timestamp_seconds gauge'
    )
    expect(body).toContain(
      `lazybackup_last_restore_test_success_timestamp_seconds{backup_id="cfg-1",backup_name="Nightly"} ${Math.floor(at / 1000)}`
    )
    const without = render()
    expect(without).not.toContain('lazybackup_last_restore_test_success_timestamp_seconds{')
  })

  test('escapes label values in every family', () => {
    const body = render({
      backups: [backup({ name: 'prod "db"\\nightly\ncopy' })],
    })
    expect(body).toContain('backup_name="prod \\"db\\"\\\\nightly\\ncopy"')
  })

  test('omits last-run series that were never recorded', () => {
    const body = render({
      backups: [
        backup({
          lastRunAtMs: null,
          lastRunSuccess: null,
          lastSuccessAtMs: null,
          lastDurationSeconds: null,
          lastSizeBytes: null,
          runsSuccess: 0,
          runsFailed: 0,
        }),
      ],
    })

    expect(body).toContain('# HELP lazybackup_backup_last_run_timestamp_seconds ')
    expect(body).not.toContain('lazybackup_backup_last_run_timestamp_seconds{')
    expect(body).not.toContain('lazybackup_backup_last_success_timestamp_seconds{')
    expect(body).not.toContain('lazybackup_backup_last_run_success{')
    expect(body).not.toContain('lazybackup_backup_last_duration_seconds{')
    expect(body).not.toContain('lazybackup_backup_last_size_bytes{')

    // Zero-valued counters are still published so alerts can use increase().
    expect(body).toContain('status="success"} 0')
    expect(body).toContain('status="failed"} 0')
  })

  test('omits last-run success while the latest run is still running', () => {
    const body = render({
      backups: [backup({ running: true, lastRunSuccess: null })],
    })
    expect(body).toContain(
      'lazybackup_backup_running{backup_id="cfg-1",backup_name="Nightly"} 1'
    )
    expect(body).not.toContain('lazybackup_backup_last_run_success{')
    // The previous finished run still reports duration and size.
    expect(body).toContain('lazybackup_backup_last_duration_seconds{')
  })

  test('reports a failed last run as 0 and an overdue backup as 1', () => {
    const body = render({
      backups: [
        backup({ overdue: true, lastRunSuccess: false, enabled: true }),
      ],
    })
    expect(body).toContain(
      'lazybackup_backup_overdue{backup_id="cfg-1",backup_name="Nightly"} 1'
    )
    expect(body).toContain(
      'lazybackup_backup_last_run_success{backup_id="cfg-1",backup_name="Nightly"} 0'
    )
  })

  test('includes storage bytes only when the cache holds a value', () => {
    expect(render()).not.toContain('lazybackup_storage_bytes')
    const withStorage = render({ storageBytes: 987654 })
    expect(withStorage).toContain('# TYPE lazybackup_storage_bytes gauge')
    expect(withStorage).toContain('lazybackup_storage_bytes 987654')
  })

  test('exposes the last successful restore timestamp only when one exists', () => {
    expect(render()).not.toContain(
      'lazybackup_last_restore_success_timestamp_seconds'
    )
    const at = Date.UTC(2026, 5, 1, 12, 0, 0)
    const body = render({ lastRestoreSuccessAtMs: at })
    expect(body).toContain(
      '# TYPE lazybackup_last_restore_success_timestamp_seconds gauge'
    )
    expect(body).toContain(
      `lazybackup_last_restore_success_timestamp_seconds ${Math.floor(at / 1000)}`
    )
  })

  test('includes storage free/total gauges when statfs reports them', () => {
    const body = render({ storageFreeBytes: 123456, storageTotalBytes: 999999 })
    expect(body).toContain('# TYPE lazybackup_storage_free_bytes gauge')
    expect(body).toContain('lazybackup_storage_free_bytes 123456')
    expect(body).toContain('# TYPE lazybackup_storage_total_bytes gauge')
    expect(body).toContain('lazybackup_storage_total_bytes 999999')
  })

  test('omits disk gauges when statfs is unavailable', () => {
    const body = render({ storageFreeBytes: null, storageTotalBytes: null })
    expect(body).not.toContain('lazybackup_storage_free_bytes')
    expect(body).not.toContain('lazybackup_storage_total_bytes')
  })

  test('update and advisory gauges come from the cache and are omitted when cold', () => {
    expect(render()).not.toContain('lazybackup_update_available')
    expect(render()).not.toContain('lazybackup_security_advisories_affecting')

    const body = render({
      updateAvailable: true,
      securityAdvisoriesAffecting: 2,
    })
    expect(body).toContain('# TYPE lazybackup_update_available gauge')
    expect(body).toContain('lazybackup_update_available 1')
    expect(body).toContain('# TYPE lazybackup_security_advisories_affecting gauge')
    expect(body).toContain('lazybackup_security_advisories_affecting 2')

    const current = render({
      updateAvailable: false,
      securityAdvisoriesAffecting: 0,
    })
    expect(current).toContain('lazybackup_update_available 0')
    expect(current).toContain('lazybackup_security_advisories_affecting 0')
  })

  test('always publishes the queued-runs gauge', () => {
    expect(render()).toContain('lazybackup_queued_runs 0')
    expect(render({ queuedRuns: 4 })).toContain('lazybackup_queued_runs 4')
  })

  test('emits HELP and TYPE for every family', () => {
    const body = render({ storageBytes: 1 })
    const names = [
      'lazybackup_info',
      'lazybackup_queued_runs',
      'lazybackup_backup_enabled',
      'lazybackup_backup_overdue',
      'lazybackup_backup_running',
      'lazybackup_backup_last_run_timestamp_seconds',
      'lazybackup_backup_last_success_timestamp_seconds',
      'lazybackup_backup_last_run_success',
      'lazybackup_backup_last_duration_seconds',
      'lazybackup_backup_last_size_bytes',
      'lazybackup_backup_runs_total',
      'lazybackup_storage_bytes',
    ]
    for (const name of names) {
      expect(body).toContain(`# HELP ${name} `)
      expect(body).toContain(`# TYPE ${name} `)
    }
  })
})

describe('lazybackup_backup_last_run_warnings', () => {
  test('renders 1 for a last run with warnings, 0 without, and omits unknown', async () => {
    const { renderPrometheusMetrics } = await import('./prometheus')
    const { gatherMetrics } = await import('./gather')
    expect(typeof gatherMetrics).toBe('function')
    const text = renderPrometheusMetrics({
      version: '0.12.0',
      backups: [
        {
          id: 'b1',
          name: 'Warned',
          enabled: true,
          overdue: false,
          running: false,
          lastRunAtMs: 1000,
          lastRunSuccess: true,
          lastSuccessAtMs: 1000,
          lastDurationSeconds: 1,
          lastSizeBytes: 1,
          lastRunWarnings: true,
          runsSuccess: 1,
          runsFailed: 0,
        },
        {
          id: 'b2',
          name: 'Clean',
          enabled: true,
          overdue: false,
          running: false,
          lastRunAtMs: 1000,
          lastRunSuccess: true,
          lastSuccessAtMs: 1000,
          lastDurationSeconds: 1,
          lastSizeBytes: 1,
          lastRunWarnings: false,
          runsSuccess: 1,
          runsFailed: 0,
        },
        {
          id: 'b3',
          name: 'Never',
          enabled: true,
          overdue: false,
          running: false,
          lastRunAtMs: null,
          lastRunSuccess: null,
          lastSuccessAtMs: null,
          lastDurationSeconds: null,
          lastSizeBytes: null,
          lastRunWarnings: null,
          runsSuccess: 0,
          runsFailed: 0,
        },
      ],
      queuedRuns: 0,
      storageBytes: null,
      lastRestoreSuccessAtMs: null,
    })
    expect(text).toContain('lazybackup_backup_last_run_warnings{backup_id="b1",backup_name="Warned"} 1')
    expect(text).toContain('lazybackup_backup_last_run_warnings{backup_id="b2",backup_name="Clean"} 0')
    expect(text).not.toContain('lazybackup_backup_last_run_warnings{backup_id="b3"')
  })
})
