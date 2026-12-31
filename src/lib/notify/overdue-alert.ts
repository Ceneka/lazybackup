import { DEFAULT_TIMEZONE, formatInTimezone } from '@/lib/cron/format'
import { getFiresAround } from '@/lib/cron/next'
import {
  isBackupOverdue,
  isRunStuck,
  isScheduleOverdue,
} from '@/lib/cron/overdue'
import { INTERRUPTED_RUN_MESSAGE } from '@/lib/backup/interrupted-runs'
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
 * Settings KV holding a JSON `{ [configId]: reference }` map. The reference is
 * the last successful run's end time (or the config's createdAt when none
 * succeeded), or `running:<historyId>` for a run that looks stuck, so one alert
 * fires per overdue stretch and survives restarts.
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
  startTime?: Date | string | null
  endTime: Date | string | null
  /** Failed only because LazyBackup restarted. */
  interrupted?: boolean
  /** End of the newest successful run (implied when this run succeeded). */
  lastSuccessEndedAt?: Date | string | null
} | null

export type OverdueAlertPlanItem = {
  configId: string
  configName: string
  /** What the alert is keyed on (see OVERDUE_ALERT_STATE_KEY). */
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

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

function lastSuccessEnd(run: OverdueAlertLatestRun): Date | string | null {
  if (run?.status === 'success' && run.endTime) return run.endTime
  return run?.lastSuccessEndedAt ?? null
}

/** Key used up to v0.10.0: the last finished run, whatever its result. */
function legacyReference(
  config: OverdueAlertConfig,
  latestRun: OverdueAlertLatestRun
): string | null {
  if (latestRun && latestRun.status !== 'running') {
    const ended = toIso(latestRun.endTime)
    if (ended) return ended
  }
  return toIso(config.createdAt)
}

/**
 * The newest run failed on schedule. That failure had its own alert (or was a
 * deliberate cancel), so an overdue alert on top would be noise. Interrupted
 * runs do not qualify: up to v0.10.0 nobody was told about them.
 */
function failureAlreadyReported(
  config: OverdueAlertConfig,
  latestRun: OverdueAlertLatestRun,
  now: Date,
  timeZone: string
): boolean {
  if (latestRun?.status !== 'failed' || latestRun.interrupted) return false
  const ended = latestRun.endTime ? new Date(latestRun.endTime) : null
  return ended != null && !isScheduleOverdue(config.schedule, ended, now, timeZone)
}

export function buildOverdueErrorMessage(input: {
  /** Last success, or creation time when `neverSucceeded`. */
  reference: Date
  schedule: string
  timeZone?: string
  neverSucceeded?: boolean
}): string {
  const timeZone = input.timeZone ?? DEFAULT_TIMEZONE
  const due = getFiresAround(input.schedule, input.reference, timeZone)?.next
  const since = formatInTimezone(input.reference, timeZone)
  return (
    `Backup is overdue: no successful run since ${
      input.neverSucceeded ? `it was created on ${since}` : since
    }` + (due ? ` (the next one was due ${formatInTimezone(due, timeZone)})` : '')
  )
}

export function buildStuckRunMessage(startedAt: Date, timeZone: string): string {
  return (
    `Backup may be stuck: still running since ${formatInTimezone(startedAt, timeZone)}. ` +
    'It was not stopped, and this backup does not run again until it ends. Check its live log and cancel it if it hangs.'
  )
}

/**
 * Pure planning for overdue alerts. Uses the same `isBackupOverdue` rule as the
 * dashboard badge / Status / metrics, minus the backups whose latest failure
 * already sent its own alert. When alerts are disabled or no webhook URL is
 * configured it does nothing and leaves the persisted state untouched (so
 * configuring the webhook later still alerts currently-overdue backups).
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
    const previous = input.previousState[config.id]
    const createdAt = config.createdAt ? new Date(config.createdAt) : null
    const rule = { ...config, createdAt }
    const lastSuccess = lastSuccessEnd(latestRun)
    const runs = {
      latestRun: latestRun && { ...latestRun, startTime: latestRun.startTime ?? null },
      lastSuccessEndedAt: lastSuccess,
    }
    if (!isBackupOverdue(rule, runs, input.now, timeZone)) {
      // A new attempt does not end the stretch, only a success does.
      if (previous && config.enabled && latestRun?.status === 'running') {
        nextState[config.id] = previous
      }
      continue
    }

    const stuck = isRunStuck(rule, runs.latestRun, input.now, timeZone)
    if (!stuck && failureAlreadyReported(config, latestRun, input.now, timeZone)) {
      if (previous) nextState[config.id] = previous
      continue
    }

    const reference = stuck
      ? `running:${latestRun?.id ?? ''}`
      : toIso(lastSuccess) ?? toIso(config.createdAt)
    if (!reference) continue
    nextState[config.id] = reference

    if (
      previous === reference ||
      // Alerted before the reference became the last success: same stretch.
      (!stuck && previous && previous === legacyReference(config, latestRun))
    ) {
      continue
    }

    const errorMessage = stuck
      ? buildStuckRunMessage(new Date(latestRun!.startTime!), timeZone)
      : buildOverdueErrorMessage({
          reference: new Date(reference),
          schedule: config.schedule,
          timeZone,
          neverSucceeded: !lastSuccess,
        })
    alerts.push({
      configId: config.id,
      configName: config.name,
      reference,
      payload: buildBackupOverduePayload({
        historyId: latestRun?.id ?? '',
        errorMessage,
        configId: config.id,
        backupName: config.name,
        endedAt: input.now,
      }),
    })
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
  /** Legacy single-webhook seam (tests). Omit for the channel-aware dispatcher. */
  loadWebhook?: () => Promise<FailureWebhookConfig | null>
  loadState: () => Promise<Record<string, string>>
  saveState: (state: Record<string, string>) => Promise<void>
  loadAlertsEnabled: () => Promise<boolean>
  getTimeZone: () => Promise<string>
  /** Legacy single-webhook seam (tests). */
  send?: (
    config: FailureWebhookConfig,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>
  /** Any main webhook or channel subscribed to backup.overdue. */
  hasOverdueTargets?: () => Promise<boolean>
  dispatch?: (
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string; configured?: boolean }>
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
  const { listLastSuccessEndByConfig, listLatestRunsByConfig } = await import(
    '@/lib/backup/latest-run'
  )
  const [latest, lastSuccess] = await Promise.all([
    listLatestRunsByConfig(configIds),
    listLastSuccessEndByConfig(configIds),
  ])
  const runs = new Map<string, OverdueAlertLatestRun>()
  for (const [configId, run] of latest) {
    runs.set(configId, {
      id: run.id,
      status: run.status,
      startTime: run.startTime,
      endTime: run.endTime,
      interrupted: run.errorSnippet === INTERRUPTED_RUN_MESSAGE,
      lastSuccessEndedAt: lastSuccess.get(configId) ?? null,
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
    loadState: defaultLoadState,
    saveState: defaultSaveState,
    loadAlertsEnabled: defaultLoadAlertsEnabled,
    getTimeZone: async () => {
      const { getAppTimezone } = await import('@/lib/settings/timezone')
      return getAppTimezone()
    },
    hasOverdueTargets: async () => {
      const { hasNotificationTarget } = await import('@/lib/notify/dispatcher')
      return hasNotificationTarget('backup.overdue')
    },
    dispatch: async (payload) => {
      const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher')
      return dispatchNotificationEvent(payload)
    },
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
  const legacy = overrides.send !== undefined || overrides.loadWebhook !== undefined
  const deps: OverdueAlertDependencies = {
    ...defaultDependencies(),
    ...overrides,
  }

  try {
    let webhook: FailureWebhookConfig | null = null
    if (legacy) {
      webhook = await (deps.loadWebhook ?? loadFailureWebhookConfig)()
      if (!webhook) {
        // No webhook URL: do nothing and do not mark alerts as sent.
        return { alertsSent: 0, alertsFailed: 0, stateChanged: false }
      }
    } else {
      const hasTargets = await (deps.hasOverdueTargets ??
        (async () => {
          const { hasNotificationTarget } = await import('@/lib/notify/dispatcher')
          return hasNotificationTarget('backup.overdue')
        }))()
      if (!hasTargets) {
        return { alertsSent: 0, alertsFailed: 0, stateChanged: false }
      }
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
        if (legacy) {
          result = await deps.send!(webhook!, alert.payload)
        } else {
          const dispatch =
            deps.dispatch ??
            (async (payload: BackupFailedPayload) => {
              const { dispatchNotificationEvent } = await import('@/lib/notify/dispatcher')
              return dispatchNotificationEvent(payload)
            })
          result = await dispatch(alert.payload)
        }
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

/**
 * One pass of the 10-minute checker. Look for overdue backups first: an
 * overdue alert that failed is retried by its dispatch (same outbox row); if
 * the outbox resend ran first and delivered it, the overdue check would send
 * the same alert a second time because its dedupe state is still unmarked.
 * The outbox resend is independent of the overdue opt-out.
 */
export async function runAlertChecks(overrides: {
  resend?: () => Promise<{ sent: number; failed?: number; dropped?: number }>
  overdue?: () => Promise<unknown>
} = {}): Promise<void> {
  try {
    await (overrides.overdue ? overrides.overdue() : runOverdueCheck())
  } catch (error) {
    console.error('Overdue alert check failed:', error)
  }
  try {
    const resend =
      overrides.resend ??
      (async () => {
        const { resendUndeliveredAlerts } = await import('@/lib/notify/alert-outbox')
        return resendUndeliveredAlerts()
      })
    const { sent } = await resend()
    if (sent > 0) console.log(`Delivered ${sent} failure alert(s) that had failed before`)
  } catch (error) {
    console.error('Resending failure alerts failed:', error)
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
 * In-process alert checks (`runAlertChecks`): first run ~5 min after boot (after catch-up had a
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
      .then(() => (options?.run ? options.run() : runAlertChecks()))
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
