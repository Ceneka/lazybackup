import {
  buildBackupFailedPayload,
  scrubNotificationError,
  type BackupFailedPayload,
} from '@/lib/notify/failure-webhook'
import {
  channelWebhookConfig,
  recordChannelDelivery,
  resolveChannelConfigForTest,
  type NotificationChannelType,
} from '@/lib/notify/channels'
import { postFailureWebhook } from '@/lib/notify/failure-webhook'
import { sendEmailNotification } from '@/lib/notify/email'
import { loadNotificationIdentity } from '@/lib/notify/context'

export function buildChannelTestPayload(): BackupFailedPayload {
  return buildBackupFailedPayload({
    historyId: 'test',
    configId: 'test',
    backupName: 'LazyBackup test notification',
    errorMessage: 'This is a test notification from LazyBackup',
  })
}

/** Validate and deliver one test event; never throws. */
export async function testChannelConfig(
  input: { id?: string; type: NotificationChannelType; config: Record<string, unknown> },
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<{ ok: true } | { ok: false; status: number; error: string; issues?: Array<{ path: string[]; message: string }> }> {
  const resolved = await resolveChannelConfigForTest(input)
  if (!resolved.ok) {
    return { ok: false, status: 400, error: 'Validation error', issues: resolved.issues }
  }
  const payload = buildChannelTestPayload()
  const identity = await loadNotificationIdentity()
  let result: { ok: boolean; error?: string }
  if (resolved.type === 'webhook') {
    const webhookConfig = channelWebhookConfig(resolved.config)!
    result = await postFailureWebhook(webhookConfig, payload, {
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    })
    if (!result.ok && result.error) {
      result = {
        ok: false,
        error: scrubNotificationError(result.error, [webhookConfig.url, webhookConfig.headersRaw]),
      }
    }
  } else if ('host' in resolved.config) {
    result = await sendEmailNotification(resolved.config, payload, {
      instanceName: identity.instanceName,
      timeoutMs: options.timeoutMs,
    })
  } else {
    result = { ok: false, error: 'Invalid channel configuration' }
  }
  if (input.id) await recordChannelDelivery(input.id, result)
  if (!result.ok) {
    return { ok: false, status: 502, error: result.error ?? 'Notification failed' }
  }
  return { ok: true }
}
