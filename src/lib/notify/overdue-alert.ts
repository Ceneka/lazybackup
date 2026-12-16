import { DEFAULT_TIMEZONE, formatInTimezone } from '@/lib/cron/format'
import {
  estimateCronIntervalMs,
  isBackupOverdue,
  type OverdueLatestRun,
} from '@/lib/cron/overdue'
import {
  buildBackupOverduePayload,
  loadFailureWebhookConfig,
  postFailureWebhook,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from '@/lib/notify/failure-webhook'

/** Opt-out switch (default true when unset). */
export const OVERDUE_ALERTS_ENABLED_KEY = 'overdueAlertsEnabled'
/**
 * Settings KV holding a JSON `{ [configId]: referenceIso }` map. The reference
 * is the latest finished run's end time (or the config's createdAt when it
 * never ran), so one alert fires per overdue stretch and survives restarts.
 */
export const OVERDUE_ALERT_STATE_KEY = 'overdueAlertState'

/** First check waits for startup catch-up to get a chance to run. */
export const OVERDUE_FIRST_CHECK_DELAY_MS = 5 * 60 * 1000
export const OVERDUE_CHECK_INTERVAL_MS = 10 * 60 * 1000

export type OverdueAlertConfig = {
  id: string
  name: string
  enabled: boolean
  schedule: string
  createdAt?: Date | string | null
  copyOfConfigId?: string | null
}

export type OverdueAlertLatestRun = {
  id?: string | null
  status: string
  endTime: Date | string | null
} | null

export type OverdueAlertPlanItem = {
  configId: string
  configName: string
  /** ISO timestamp the alert is keyed on. */
  reference: string
  payload: BackupFailedPayload
}

export type OverdueAlertPlan = {
  alerts: OverdueAlertPlanItem[]
  nextState: Record<string, string>
}

export function parseOverdueAlertState(
  raw: string | null | undefined
): Record<string, string> {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const state: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key && typeof value === 'string' && value.trim()) state[key] = value
    }
    return state
  } catch {
    return {}
  }
}

/** Setting values are validated as true/false; anything else keeps the default. */
export function isOverdueAlertsEnabledValue(
  raw: string | null | undefined
): boolean {
  return (raw ?? '').trim().toLowerCase() !== 'false'
}

/** Human label for the estimated cron gap, e.g. `1 hour`, `2 days`. */
export function formatOverdueInterval(ms: number): string {
  const MINUTE = 60 * 1000
  const HOUR = 60 * MINUTE
  const DAY = 24 * HOUR
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown interval'

  if (ms % DAY === 0) {
    const days = ms / DAY
    return days === 1 ? '1 day' : `${days} days`
  }
  if (ms % HOUR === 0) {
    const hours = ms / HOUR
    return hours === 1 ? '1 hour' : `${hours} hours`
  }
  if (ms % MINUTE === 0) {
    const minutes = ms / MINUTE
    return minutes === 1 ? '1 minute' : `${minutes} minutes`
  }
  const minutes = Math.max(1, Math.round(ms / MINUTE))
  return `${minutes} minutes`
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

/** Exactly the timestamp `isScheduleOverdue` compares against. */
function overdueReference(
  config: OverdueAlertConfig,
  latestRun: OverdueAlertLatestRun
): string | null {
  if (latestRun && latestRun.status !== 'running') {
    const ended = toIso(latestRun.endTime)
    if (ended) return ended
  }
  return toIso(config.createdAt)
}

export function buildOverdueErrorMessage(input: {
  reference: Date
  schedule: string
  timeZone?: string
}): string {
  const timeZone = input.timeZone ?? DEFAULT_TIMEZONE
  const interval = estimateCronIntervalMs(input.schedule, timeZone)
  const intervalLabel =
    interval != null ? formatOverdueInterval(interval) : input.schedule
  return `Backup is overdue: no completed run since ${formatInTimezone(
    input.reference,
    timeZone
  )} (expected about every ${intervalLabel})`
}

/**
 * Pure planning for overdue alerts. Uses the same `isBackupOverdue` rule as the
 * dashboard badge / Status / metrics. When alerts are disabled or no webhook
 * URL is configured it does nothing and leaves the persisted state untouched
 * (so configuring the webhook later still alerts currently-overdue backups).
 */
export function planOverdueAlerts(input: {
  configs: readonly OverdueAlertConfig[]
  latestRuns: ReadonlyMap<string, OverdueAlertLatestRun>
  previousState: Readonly<Record<string, string>>
  now: Date
  timeZone?: string
  alertsEnabled?: boolean
  webhookConfigured: boolean
}): OverdueAlertPlan {
  if (input.alertsEnabled === false || !input.webhookConfigured) {
    return { alerts: [], nextState: { ...input.previousState } }
  }

  const timeZone = input.timeZone ?? DEFAULT_TIMEZONE
  const alerts: OverdueAlertPlanItem[] = []
  const nextState: Record<string, string> = {}

  for (const config of input.configs) {
    const latestRun = input.latestRuns.get(config.id) ?? null
    const createdAt = config.createdAt ? new Date(config.createdAt) : null
    if (
      !isBackupOverdue(
        { ...config, createdAt },
        latestRun as OverdueLatestRun,
        input.now,
        timeZone
      )
    ) {
      continue
    }
    const reference = overdueReference(config, latestRun)
    if (!reference) continue

    if (input.previousState[config.id] === reference) {
      nextState[config.id] = reference
      continue
    }

    const referenceDate = new Date(reference)
    const errorMessage = buildOverdueErrorMessage({
      reference: referenceDate,
      schedule: config.schedule,
      timeZone,
    })
    const payload = buildBackupOverduePayload({
      historyId: latestRun?.id ?? '',
      errorMessage,
      configId: config.id,
      backupName: config.name,
      endedAt: input.now,
    })
    alerts.push({
      configId: config.id,
      configName: config.name,
      reference,
      payload,
    })
    nextState[config.id] = reference
  }

  return { alerts, nextState }
}

function statesEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>
): boolean {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key])
}

export type OverdueAlertDependencies = {
  loadConfigs: () => Promise<OverdueAlertConfig[]>
  loadLatestRuns: (
    configIds: readonly string[]
  ) => Promise<ReadonlyMap<string, OverdueAlertLatestRun>>
  loadWebhook: () => Promise<FailureWebhookConfig | null>
  loadState: () => Promise<Record<string, string>>
  saveState: (state: Record<string, string>) => Promise<void>
  loadAlertsEnabled: () => Promise<boolean>
  getTimeZone: () => Promise<string>
  send: (
    config: FailureWebhookConfig,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>
  now: () => Date
  logError: (message: string, error?: unknown) => void
}

export type OverdueCheckResult = {
  alertsSent: number
  alertsFailed: number
  stateChanged: boolean
}

async function defaultLoadConfigs(): Promise<OverdueAlertConfig[]> {
  const { db } = await import('@/lib/db')
  const rows = await db.query.backupConfigs.findMany({
    columns: {
      id: true,
      name: true,
      enabled: true,
      schedule: true,
      createdAt: true,
      copyOfConfigId: true,
    },
  })
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    schedule: row.schedule,
    createdAt: row.createdAt,
    copyOfConfigId: row.copyOfConfigId,
  }))
}

async function defaultLoadLatestRuns(
  configIds: readonly string[]
): Promise<ReadonlyMap<string, OverdueAlertLatestRun>> {
  const { listLatestRunsByConfig } = await import('@/lib/backup/latest-run')
  const latest = await listLatestRunsByConfig(configIds)
  const runs = new Map<string, OverdueAlertLatestRun>()
  for (const [configId, run] of latest) {
    runs.set(configId, {
      id: run.id,
      status: run.status,
      endTime: run.endTime,
    })
  }
  return runs
}

async function defaultLoadState(): Promise<Record<string, string>> {
  const { db } = await import('@/lib/db')
  const { settings } = await import('@/lib/db/schema')
  const { eq } = await import('drizzle-orm')
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, OVERDUE_ALERT_STATE_KEY),
  })
  return parseOverdueAlertState(row?.value)
}

async function defaultSaveState(state: Record<string, string>): Promise<void> {
  const value = JSON.stringify(state)
  const { db } = await import('@/lib/db')
  const { settings } = await import('@/lib/db/schema')
  const { eq } = await import('drizzle-orm')
  const { nanoid } = await import('nanoid')

  const existing = await db.query.settings.findFirst({
    where: eq(settings.key, OVERDUE_ALERT_STATE_KEY),
  })
  if (existing) {
    if (existing.value === value) return
    await db
      .update(settings)
      .set({ value, updatedAt: new Date() })
      .where(eq(settings.key, OVERDUE_ALERT_STATE_KEY))
    return
  }
  await db.insert(settings).values({
    id: nanoid(),
    key: OVERDUE_ALERT_STATE_KEY,
    value,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

async function defaultLoadAlertsEnabled(): Promise<boolean> {
  const { db } = await import('@/lib/db')
  const { settings } = await import('@/lib/db/schema')
  const { eq } = await import('drizzle-orm')
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, OVERDUE_ALERTS_ENABLED_KEY),
  })
  return isOverdueAlertsEnabledValue(row?.value)
}

function defaultDependencies(): OverdueAlertDependencies {
  return {
    loadConfigs: defaultLoadConfigs,
    loadLatestRuns: defaultLoadLatestRuns,
    loadWebhook: loadFailureWebhookConfig,
    loadState: defaultLoadState,
    saveState: defaultSaveState,
    loadAlertsEnabled: defaultLoadAlertsEnabled,
    getTimeZone: async () => {
      const { getAppTimezone } = await import('@/lib/settings/timezone')
      return getAppTimezone()
    },
    send: (config, payload) => postFailureWebhook(config, payload),
    now: () => new Date(),
    logError: (message, error) => {
      if (error === undefined) console.error(message)
      else console.error(message, error)
    },
  }
}

/**
 * Read configs/latest runs/settings, plan, send the failure webhook once per
 * overdue stretch and persist the dedupe state. Never throws.
 */
export async function runOverdueCheck(
  overrides: Partial<OverdueAlertDependencies> = {}
): Promise<OverdueCheckResult> {
  const deps: OverdueAlertDependencies = {
    ...defaultDependencies(),
    ...overrides,
  }

  try {
    const webhook = await deps.loadWebhook()
    if (!webhook) {
      // No webhook URL: do nothing and do not mark alerts as sent.
      return { alertsSent: 0, alertsFailed: 0, stateChanged: false }
    }

    const alertsEnabled = await deps.loadAlertsEnabled()
    if (!alertsEnabled) {
      return { alertsSent: 0, alertsFailed: 0, stateChanged: false }
    }

    const [configs, previousState, timeZone] = await Promise.all([
      deps.loadConfigs(),
      deps.loadState(),
      deps.getTimeZone(),
    ])
    const latestRuns = await deps.loadLatestRuns(configs.map((c) => c.id))

    const plan = planOverdueAlerts({
      configs,
      latestRuns,
      previousState,
      now: deps.now(),
      timeZone,
      alertsEnabled,
      webhookConfigured: true,
    })

    const nextState = { ...plan.nextState }
    let alertsSent = 0
    let alertsFailed = 0

    for (const alert of plan.alerts) {
      let result: { ok: boolean; error?: string }
      try {
        result = await deps.send(webhook, alert.payload)
      } catch (error) {
        result = {
          ok: false,
          error: error instanceof Error ? error.message : 'Webhook request failed',
        }
      }
      if (result.ok) {
        alertsSent += 1
      } else {
        alertsFailed += 1
        // Not delivered: leave the config unmarked so the next check retries.
        delete nextState[alert.configId]
        deps.logError(
          `Overdue webhook failed for backup "${alert.configName}": ${
            result.error ?? 'unknown error'
          }`
        )
      }
    }

    const stateChanged = !statesEqual(nextState, previousState)
    if (stateChanged) {
      await deps.saveState(nextState)
    }
    return { alertsSent, alertsFailed, stateChanged }
  } catch (error) {
    deps.logError('Overdue alert check failed:', error)
    return { alertsSent: 0, alertsFailed: 0, stateChanged: false }
  }
}

type OverdueTimers = {
  timeout: ReturnType<typeof setTimeout> | null
  interval: ReturnType<typeof setInterval> | null
  inFlight: boolean
}

type GlobalWithOverdue = typeof globalThis & {
  __lazybackupOverdueChecker?: OverdueTimers
}

function overdueState(): OverdueTimers {
  const g = globalThis as GlobalWithOverdue
  g.__lazybackupOverdueChecker ??= {
    timeout: null,
    interval: null,
    inFlight: false,
  }
  return g.__lazybackupOverdueChecker
}

function unrefTimer(timer: { unref?: () => void }): void {
  if (typeof timer.unref === 'function') timer.unref()
}

/**
 * In-process overdue check: first run ~5 min after boot (after catch-up had a
 * chance), then every 10 min. Timers are unref'd so they never hold the
 * process open; errors are logged and swallowed.
 */
export function startOverdueAlertChecker(options?: {
  firstDelayMs?: number
  intervalMs?: number
  run?: () => Promise<unknown>
}): void {
  const state = overdueState()
  if (state.timeout || state.interval) return

  const firstDelay = options?.firstDelayMs ?? OVERDUE_FIRST_CHECK_DELAY_MS
  const interval = options?.intervalMs ?? OVERDUE_CHECK_INTERVAL_MS

  const runSafely = () => {
    if (state.inFlight) return
    state.inFlight = true
    void Promise.resolve()
      .then(() => (options?.run ? options.run() : runOverdueCheck()))
      .catch((error) => {
        console.error('❌ Overdue alert check failed:', error)
      })
      .finally(() => {
        state.inFlight = false
      })
  }

  const timeout = setTimeout(() => {
    runSafely()
    state.interval = setInterval(runSafely, interval)
    unrefTimer(state.interval)
  }, firstDelay)
  unrefTimer(timeout)
  state.timeout = timeout
}

/** Test/dev hook: stop both timers and allow a fresh start. */
export function stopOverdueAlertChecker(): void {
  const state = overdueState()
  if (state.timeout) clearTimeout(state.timeout)
  if (state.interval) clearInterval(state.interval)
  state.timeout = null
  state.interval = null
  state.inFlight = false
}
