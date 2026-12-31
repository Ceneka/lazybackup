/** Notification event names shared by webhook settings, channels and MCP. */
export const FAILURE_EVENT_TYPES = [
  'backup.failed',
  'backup.overdue',
  'backup.verify_failed',
  'backup.restore_test_failed',
  'backup.containers_not_started',
  'restore.failed',
  'instance.startup_failed',
] as const

export const WARNING_EVENT = 'backup.warning'

export const NOTIFICATION_EVENT_TYPES = [
  ...FAILURE_EVENT_TYPES,
  WARNING_EVENT,
] as const

export type FailureEventType = (typeof FAILURE_EVENT_TYPES)[number]
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number]

export const NOTIFICATION_EVENT_LABELS: Record<NotificationEventType, string> = {
  'backup.failed': 'Backup failed',
  'backup.overdue': 'Backup overdue',
  'backup.verify_failed': 'Backup verification found problems',
  'backup.restore_test_failed': 'Backup restore test failed',
  'backup.containers_not_started': 'Containers were not started again',
  'restore.failed': 'Restore failed',
  'instance.startup_failed': 'LazyBackup failed to start',
  'backup.warning': 'Backup finished with warnings',
}

export function isNotificationEventType(value: unknown): value is NotificationEventType {
  return (
    typeof value === 'string' &&
    (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(value)
  )
}

/** Parse a stored/requested event list; unknown and duplicate entries are dropped. */
export function normalizeNotificationEvents(value: unknown): NotificationEventType[] {
  let raw: unknown = value
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!Array.isArray(raw)) return []
  const seen = new Set<NotificationEventType>()
  for (const item of raw) {
    if (isNotificationEventType(item)) seen.add(item)
  }
  return NOTIFICATION_EVENT_TYPES.filter((event) => seen.has(event))
}

/** What a new channel subscribes to until edited: every failure event. */
export const DEFAULT_CHANNEL_EVENTS: FailureEventType[] = [...FAILURE_EVENT_TYPES]
