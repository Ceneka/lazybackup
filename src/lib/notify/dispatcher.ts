import {
  FAILURE_WEBHOOK_WARNINGS_KEY,
  parseBooleanSetting,
} from '@/lib/notify/settings'
import {
  loadFailureWebhookConfig,
  postFailureWebhook,
  type BackupFailedPayload,
  type FailureWebhookConfig,
} from '@/lib/notify/failure-webhook'
import { sendAlertReliably, type AlertSender } from '@/lib/notify/alert-outbox'
import { channelIsSubscribed, parseChannelConfig } from '@/lib/notify/channels'
import { sendEmailNotification } from '@/lib/notify/email'
import { enrichNotificationPayload } from '@/lib/notify/context'
import type { NotificationEventType } from '@/lib/notify/events'
import { db } from '@/lib/db'
import { notificationChannels, settings } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'

export type NotificationTarget = {
  /** 'main' for the main webhook; channel id otherwise. */
  key: string
  kind: 'main' | 'webhook' | 'email'
  config: FailureWebhookConfig
  /** Receives the payload; config argument is the placeholder `config`. */
  send: AlertSender
}

const PLACEHOLDER_WEBHOOK: FailureWebhookConfig = {
  url: '',
  method: 'POST',
  headersRaw: '',
  bodyTemplate: '',
}

async function isMainWarningEnabled(): Promise<boolean> {
  try {
    const row = await db.query.settings.findFirst({
      where: eq(settings.key, FAILURE_WEBHOOK_WARNINGS_KEY),
      columns: { value: true },
    })
    return parseBooleanSetting(row?.value, false)
  } catch {
    return false
  }
}

async function loadEnabledChannels(): Promise<Array<typeof notificationChannels.$inferSelect>> {
  try {
    return await db
      .select()
      .from(notificationChannels)
      .where(eq(notificationChannels.enabled, true))
  } catch {
    return []
  }
}

/**
 * Targets for one event: the main webhook (when its URL is set; warnings only
 * with `failureWebhookWarnings=true`) plus every enabled channel subscribed to
 * the event. One broken channel config never hides the others.
 */
export async function loadNotificationTargets(
  event: NotificationEventType | string,
  options: {
    mainWebhook?: FailureWebhookConfig | null
    channels?: ReadonlyArray<typeof notificationChannels.$inferSelect>
    mainWarningsEnabled?: boolean
  } = {}
): Promise<NotificationTarget[]> {
  const targets: NotificationTarget[] = []
  const main =
    options.mainWebhook !== undefined
      ? options.mainWebhook
      : await loadFailureWebhookConfig()
  const warningEvent = event === 'backup.warning'
  const mainAllowed =
    Boolean(main) &&
    (!warningEvent ||
      (options.mainWarningsEnabled ?? (await isMainWarningEnabled())))
  if (main && mainAllowed) {
    const mainConfig = main
    targets.push({
      key: 'main',
      kind: 'main',
      config: mainConfig,
      send: (_cfg, payload) => postFailureWebhook(mainConfig, payload),
    })
  }
  const channels = options.channels ?? (await loadEnabledChannels())
  for (const row of channels) {
    if (!row.enabled) continue
    if (!channelIsSubscribed(row, event)) continue
    const config = parseChannelConfig(row.type, row.config)
    if (!config) continue
    if (row.type === 'webhook' && 'url' in config) {
      const webhookConfig = config
      targets.push({
        key: row.id,
        kind: 'webhook',
        config: {
          url: webhookConfig.url,
          method: webhookConfig.method,
          headersRaw: webhookConfig.headersRaw,
          bodyTemplate: webhookConfig.bodyTemplate,
        },
        send: (cfg, payload) => postFailureWebhook(cfg, payload),
      })
    } else if (row.type === 'email' && 'host' in config) {
      const emailConfig = config
      targets.push({
        key: row.id,
        kind: 'email',
        config: PLACEHOLDER_WEBHOOK,
        send: (_cfg, payload) =>
          sendEmailNotification(emailConfig, payload, {
            instanceName: payload.instanceName ?? undefined,
          }),
      })
    }
  }
  return targets
}

/** Whether any target (main webhook or channel) would receive this event. */
export async function hasNotificationTarget(event: NotificationEventType): Promise<boolean> {
  return (await loadNotificationTargets(event)).length > 0
}

async function recordIfChannel(target: NotificationTarget, result: { ok: boolean; error?: string }, now: Date) {
  if (target.key === 'main') return
  try {
    const { recordChannelDelivery } = await import('@/lib/notify/channels')
    await recordChannelDelivery(target.key, result, now)
  } catch {
    // informational only
  }
}

export type DispatchResult = {
  configured: boolean
  ok: boolean
  sent: number
  failed: number
  error?: string
  results: Array<{ key: string; kind: NotificationTarget['kind']; ok: boolean; error?: string }>
}

export type DispatchOptions = {
  targets?: NotificationTarget[]
  /** false = deliver once, no durable outbox (startup and stale-check alerts). */
  outbox?: boolean
  /** Skip loading context fields (tests with injected payloads). */
  skipEnrich?: boolean
  now?: () => Date
  database?: (typeof import('@/lib/db'))['db']
  /** Custom sender (tests). */
  sendOne?: (
    target: NotificationTarget,
    payload: BackupFailedPayload
  ) => Promise<{ ok: boolean; error?: string }>
}

/**
 * Deliver one failure/warning event to every configured target, in parallel.
 * One failing target never blocks another. Returns ok when at least one target
 * accepted it; `configured:false` means nobody is subscribed/configured.
 */
export async function dispatchNotificationEvent(
  payload: BackupFailedPayload,
  options: DispatchOptions = {}
): Promise<DispatchResult> {
  const now = options.now ?? (() => new Date())
  const enriched = options.skipEnrich ? payload : await enrichNotificationPayload(payload)
  const targets = options.targets ?? (await loadNotificationTargets(enriched.event))
  if (targets.length === 0) {
    return { configured: false, ok: false, sent: 0, failed: 0, results: [] }
  }
  const useOutbox = options.outbox !== false
  const results = await Promise.all(
    targets.map(async (target) => {
      let result: { ok: boolean; error?: string }
      if (options.sendOne) {
        try {
          result = await options.sendOne(target, enriched)
        } catch (error) {
          result = {
            ok: false,
            error: error instanceof Error ? error.message : 'Notification failed',
          }
        }
      } else if (useOutbox) {
        result = await sendAlertReliably(
          target.config,
          enriched,
          {
            send: target.send,
            targetKey: target.key,
            database: options.database,
            now,
          }
        )
      } else {
        try {
          result = await target.send(target.config, enriched)
        } catch (error) {
          result = {
            ok: false,
            error: error instanceof Error ? error.message : 'Notification failed',
          }
        }
      }
      if (target.key !== 'main') {
        await recordIfChannel(target, result, now())
      }
      return {
        key: target.key,
        kind: target.kind,
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
      }
    })
  )
  const sent = results.filter((row) => row.ok).length
  const failed = results.length - sent
  const errors = results
    .filter((row) => !row.ok)
    .map((row) => `${row.key}: ${row.error ?? 'failed'}`)
  return {
    configured: true,
    ok: sent > 0,
    sent,
    failed,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    results,
  }
}
