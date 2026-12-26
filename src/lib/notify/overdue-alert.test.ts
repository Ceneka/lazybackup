import { describe, expect, test } from 'bun:test'
import { formatInTimezone } from '@/lib/cron/format'
import {
  isOverdueAlertsEnabledValue,
  parseOverdueAlertState,
  planOverdueAlerts,
  runOverdueCheck,
  type OverdueAlertConfig,
  type OverdueAlertDependencies,
  type OverdueAlertLatestRun,
} from './overdue-alert'
import type { BackupFailedPayload, FailureWebhookConfig } from './failure-webhook'

const NOW = new Date('2026-08-13T12:00:00.000Z')
const HOURLY = '0 * * * *'
const OLD_END = '2026-08-13T07:00:00.000Z' // 5h ago: > 1h interval + 2h grace
const NEW_END = '2026-08-13T08:00:00.000Z' // 4h ago, also overdue but a new reference
const RECENT_END = '2026-08-13T11:30:00.000Z' // 30m ago: not overdue

function config(overrides: Partial<OverdueAlertConfig> = {}): OverdueAlertConfig {
  return {
    id: 'cfg-1',
    name: 'Hourly backup',
    enabled: true,
    schedule: HOURLY,
    createdAt: '2026-08-01T00:00:00.000Z',
    copyOfConfigId: null,
    ...overrides,
  }
}

function runs(
  entries: Array<[string, OverdueAlertLatestRun]>
): Map<string, OverdueAlertLatestRun> {
  return new Map(entries)
}

function oldRun(
  endTime: string | null = OLD_END,
  overrides: Partial<NonNullable<OverdueAlertLatestRun>> = {}
): NonNullable<OverdueAlertLatestRun> {
  return { id: 'hist-old', status: 'success', endTime, ...overrides }
}

describe('planOverdueAlerts', () => {
  test('alerts once for an overdue backup and marks its reference', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([['cfg-1', oldRun()]]),
      previousState: {},
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })

    expect(plan.alerts).toHaveLength(1)
    const alert = plan.alerts[0]
    expect(alert.configId).toBe('cfg-1')
    expect(alert.configName).toBe('Hourly backup')
    expect(alert.reference).toBe(OLD_END)
    expect(alert.payload.event).toBe('backup.overdue')
    expect(alert.payload.configId).toBe('cfg-1')
    expect(alert.payload.backupName).toBe('Hourly backup')
    expect(alert.payload.historyId).toBe('hist-old')
    expect(alert.payload.errorMessage).toContain(
      'Backup is overdue: no successful run since'
    )
    expect(alert.payload.errorMessage).toContain(
      formatInTimezone(new Date(OLD_END), 'UTC')
    )
    expect(alert.payload.errorMessage).toContain('the next one was due')
    expect(alert.payload.endedAt).toBe(NOW.toISOString())
    expect(plan.nextState).toEqual({ 'cfg-1': OLD_END })
  })

  test('a never-run backup uses createdAt as reference and an empty historyId', () => {
    const created = '2026-08-10T00:00:00.000Z'
    const plan = planOverdueAlerts({
      configs: [config({ createdAt: created, schedule: '0 2 * * *' })],
      latestRuns: new Map(),
      previousState: {},
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })

    expect(plan.alerts).toHaveLength(1)
    expect(plan.alerts[0].reference).toBe(created)
    expect(plan.alerts[0].payload.historyId).toBe('')
    expect(plan.alerts[0].payload.errorMessage).toContain(
      'no successful run since it was created on'
    )
    expect(plan.nextState).toEqual({ 'cfg-1': created })
  })

  test('does not repeat while the reference is unchanged', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([['cfg-1', oldRun()]]),
      previousState: { 'cfg-1': OLD_END },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })

    expect(plan.alerts).toEqual([])
    expect(plan.nextState).toEqual({ 'cfg-1': OLD_END })
  })

  test('a new run resets the cycle (prunes state, then alerts with the new reference)', () => {
    const afterRecentRun = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([
        ['cfg-1', oldRun(RECENT_END, { id: 'hist-new' })],
      ]),
      previousState: { 'cfg-1': OLD_END },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })
    expect(afterRecentRun.alerts).toEqual([])
    expect(afterRecentRun.nextState).toEqual({})

    const nextOverdue = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([
        ['cfg-1', oldRun(NEW_END, { id: 'hist-new' })],
      ]),
      previousState: {},
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })
    expect(nextOverdue.alerts).toHaveLength(1)
    expect(nextOverdue.alerts[0].reference).toBe(NEW_END)
    expect(nextOverdue.alerts[0].payload.historyId).toBe('hist-new')
    expect(nextOverdue.nextState).toEqual({ 'cfg-1': NEW_END })
  })

  test('re-alerts when a newer finished run leaves the backup still overdue', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([
        ['cfg-1', oldRun(NEW_END, { id: 'hist-newer' })],
      ]),
      previousState: { 'cfg-1': OLD_END },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })
    expect(plan.alerts).toHaveLength(1)
    expect(plan.alerts[0].reference).toBe(NEW_END)
    expect(plan.nextState).toEqual({ 'cfg-1': NEW_END })
  })

  test('disabled, linked-copy and running backups never alert', () => {
    const plan = planOverdueAlerts({
      configs: [
        config({ id: 'disabled', enabled: false }),
        config({ id: 'copy', copyOfConfigId: 'parent' }),
        config({ id: 'running' }),
      ],
      latestRuns: runs([
        ['disabled', oldRun()],
        ['copy', oldRun()],
        ['running', { id: 'hist-run', status: 'running', endTime: null }],
      ]),
      previousState: {
        disabled: OLD_END,
        copy: OLD_END,
        running: OLD_END,
      },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })

    expect(plan.alerts).toEqual([])
    // A new attempt does not end the stretch: no second alert if it fails too.
    expect(plan.nextState).toEqual({ running: OLD_END })
  })

  function planOne(
    run: OverdueAlertLatestRun,
    previousState: Record<string, string> = {},
    over: Partial<OverdueAlertConfig> = {},
    now = NOW
  ) {
    return planOverdueAlerts({
      configs: [config(over)],
      latestRuns: runs([['cfg-1', run]]),
      previousState,
      now,
      timeZone: 'UTC',
      webhookConfigured: true,
    })
  }

  test('an interrupted run does not hide that backups stopped', () => {
    const run = {
      id: 'hist-cut',
      status: 'failed',
      startTime: RECENT_END,
      endTime: RECENT_END,
      interrupted: true,
      lastSuccessEndedAt: OLD_END,
    }
    const plan = planOne(run)
    expect(plan.alerts.map((alert) => alert.reference)).toEqual([OLD_END])
    expect(planOne(run, plan.nextState).alerts).toEqual([])
  })

  test('a failure that already alerted does not add an overdue alert', () => {
    // Also the upgrade case: long-failing backups must not all alert at once.
    const run = {
      id: 'hist-bad',
      status: 'failed',
      startTime: RECENT_END,
      endTime: RECENT_END,
      lastSuccessEndedAt: OLD_END,
    }
    expect(planOne(run)).toEqual({ alerts: [], nextState: {} })
    // Once the failing runs stop too, nobody is reporting it any more.
    const later = planOne(run, {}, {}, new Date('2026-08-13T18:00:00.000Z'))
    expect(later.alerts.map((alert) => alert.reference)).toEqual([OLD_END])
  })

  test('a stretch alerted before the upgrade is not alerted again', () => {
    const run = {
      id: 'hist-bad',
      status: 'failed',
      startTime: NEW_END,
      endTime: NEW_END,
      lastSuccessEndedAt: OLD_END,
    }
    const plan = planOne(run, { 'cfg-1': NEW_END })
    expect(plan.alerts).toEqual([])
    expect(plan.nextState).toEqual({ 'cfg-1': OLD_END })
  })

  test('a stuck run alerts once, says it was not stopped, and names the run', () => {
    const run = {
      id: 'hist-hung',
      status: 'running',
      startTime: '2026-08-12T02:00:00.000Z',
      endTime: null,
      lastSuccessEndedAt: '2026-08-11T02:00:00.000Z',
    }
    const plan = planOne(run)
    expect(plan.alerts).toHaveLength(1)
    expect(plan.alerts[0]!.payload.historyId).toBe('hist-hung')
    expect(plan.alerts[0]!.payload.errorMessage).toContain('still running since')
    expect(plan.nextState).toEqual({ 'cfg-1': 'running:hist-hung' })
    expect(planOne(run, plan.nextState).alerts).toEqual([])
  })

  test('prunes entries of deleted configurations', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([['cfg-1', oldRun()]]),
      previousState: { 'cfg-1': OLD_END, 'cfg-deleted': OLD_END },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: true,
    })

    expect(plan.alerts).toEqual([])
    expect(plan.nextState).toEqual({ 'cfg-1': OLD_END })
  })

  test('missing webhook does not send or mark anything', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([['cfg-1', oldRun()]]),
      previousState: { 'cfg-other': OLD_END },
      now: NOW,
      timeZone: 'UTC',
      webhookConfigured: false,
    })

    expect(plan.alerts).toEqual([])
    expect(plan.nextState).toEqual({ 'cfg-other': OLD_END })
  })

  test('disabled alerts do not send or mark anything', () => {
    const plan = planOverdueAlerts({
      configs: [config()],
      latestRuns: runs([['cfg-1', oldRun()]]),
      previousState: {},
      now: NOW,
      timeZone: 'UTC',
      alertsEnabled: false,
      webhookConfigured: true,
    })

    expect(plan.alerts).toEqual([])
    expect(plan.nextState).toEqual({})
  })
})

describe('overdue alert helpers', () => {
  test('parseOverdueAlertState tolerates missing/invalid JSON and filters values', () => {
    expect(parseOverdueAlertState(null)).toEqual({})
    expect(parseOverdueAlertState('')).toEqual({})
    expect(parseOverdueAlertState('not json')).toEqual({})
    expect(parseOverdueAlertState('[]')).toEqual({})
    expect(
      parseOverdueAlertState('{"a":"2026-01-01T00:00:00.000Z","b":1,"c":"  "}')
    ).toEqual({ a: '2026-01-01T00:00:00.000Z' })
  })

  test('isOverdueAlertsEnabledValue defaults to true and only false disables it', () => {
    expect(isOverdueAlertsEnabledValue(undefined)).toBe(true)
    expect(isOverdueAlertsEnabledValue(null)).toBe(true)
    expect(isOverdueAlertsEnabledValue('true')).toBe(true)
    expect(isOverdueAlertsEnabledValue('false')).toBe(false)
    expect(isOverdueAlertsEnabledValue(' FALSE ')).toBe(false)
  })
})

describe('runOverdueCheck dependency injection', () => {
  const webhook: FailureWebhookConfig = {
    url: 'https://hooks.example.com/x',
    method: 'POST',
    headersRaw: '',
    bodyTemplate: '',
  }

  function makeDeps(
    overrides: Partial<OverdueAlertDependencies> = {}
  ) {
    let state: Record<string, string> = {}
    const sent: BackupFailedPayload[] = []
    const saves: Record<string, string>[] = []
    const deps: OverdueAlertDependencies = {
      loadConfigs: async () => [config()],
      loadLatestRuns: async () => runs([['cfg-1', oldRun()]]),
      loadWebhook: async () => webhook,
      loadState: async () => state,
      saveState: async (next: Record<string, string>) => {
        saves.push(next)
        state = next
      },
      loadAlertsEnabled: async () => true,
      getTimeZone: async () => 'UTC',
      send: async (_cfg: FailureWebhookConfig, payload: BackupFailedPayload) => {
        sent.push(payload)
        return { ok: true }
      },
      now: () => NOW,
      logError: () => {},
      ...overrides,
    }
    return { deps, sent, saves }
  }

  test('sends once, persists the reference, and does not repeat on the next check', async () => {
    const { deps, sent, saves } = makeDeps()

    const first = await runOverdueCheck(deps)
    expect(first).toEqual({ alertsSent: 1, alertsFailed: 0, stateChanged: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].event).toBe('backup.overdue')
    expect(saves).toEqual([{ 'cfg-1': OLD_END }])

    const second = await runOverdueCheck(deps)
    expect(second).toEqual({ alertsSent: 0, alertsFailed: 0, stateChanged: false })
    expect(sent).toHaveLength(1)
    expect(saves).toHaveLength(1)
  })

  test('missing webhook sends nothing and does not save state', async () => {
    const { deps, sent, saves } = makeDeps({
      loadWebhook: async () => null,
    })

    const result = await runOverdueCheck(deps)
    expect(result).toEqual({ alertsSent: 0, alertsFailed: 0, stateChanged: false })
    expect(sent).toHaveLength(0)
    expect(saves).toHaveLength(0)
  })

  test('failed delivery leaves the config unmarked so the next check retries', async () => {
    let attempts = 0
    let fail = true
    const { deps, saves } = makeDeps({
      send: async () => {
        attempts += 1
        return fail
          ? { ok: false, error: 'webhook down' }
          : { ok: true }
      },
    })

    const failed = await runOverdueCheck(deps)
    expect(failed).toEqual({ alertsSent: 0, alertsFailed: 1, stateChanged: false })
    expect(attempts).toBe(1)
    expect(saves).toHaveLength(0)

    fail = false
    const retried = await runOverdueCheck(deps)
    expect(retried).toEqual({ alertsSent: 1, alertsFailed: 0, stateChanged: true })
    expect(attempts).toBe(2)
    expect(saves).toEqual([{ 'cfg-1': OLD_END }])
  })
})
