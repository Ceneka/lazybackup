import { getSchedulerStatus } from '@/lib/recovery/pause'
import { listApiTokens } from '@/lib/auth/api-tokens'
import { sessionCookieSecure } from '@/lib/auth/session'
import { getPasswordHash } from '@/lib/auth/settings'
import { countPasskeys } from '@/lib/auth/webauthn'
import { getEncryptionKeyStatus } from '@/lib/crypto/keys'
import { listLastSuccessEndByConfig, listLatestRunsByConfig } from '@/lib/backup/latest-run'
import { parseRestoreTargetSummary, type RestoreTargetSummary } from '@/lib/backup/restore-target-summary'
import {
  CHUNK_GC_SKIP_WARN_AFTER,
  loadChunkGcSkips,
} from '@/lib/backup/chunk-gc-skips'
import { isBackupOverdue } from '@/lib/cron/overdue'
import { db } from '@/lib/db'
import { backupHistory, restoreRuns, settings, verifyRuns } from '@/lib/db/schema'
import { gatherDiskSpaceSnapshot } from '@/lib/maintenance/disk-space'
import {
  dedupVerifySchedulingEnabled,
  readDedupVerifyIntervals,
} from '@/lib/maintenance/verify-settings'
import { FAILURE_WEBHOOK_URL_KEY } from '@/lib/notify/failure-webhook'
import { getQueuedRuns } from '@/lib/scheduler/run-queue-service'
import type { QueuedRunSnapshot } from '@/lib/scheduler/run-queue'
import { getAppTimezone } from '@/lib/settings/timezone'
import { getAppUpdateInfo } from '@/lib/version/check-update'
import type { SecurityAdvisory } from '@/lib/version/advisories'
import { and, desc, eq, gte, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import {
  buildStatusChecks,
  summarizeStatusChecks,
  type StatusSnapshot,
} from './build-status'

function daysSince(date: Date | null | undefined): number | null {
  if (!date) return null
  const ms = Date.now() - new Date(date).getTime()
  if (Number.isNaN(ms) || ms < 0) return 0
  return Math.floor(ms / (24 * 60 * 60 * 1000))
}

export type OperatorStatusPayload = {
  generatedAt: string
  timezone: string
  /** Scheduled/catch-up/retry runs waiting for a concurrency slot. */
  queuedRuns: QueuedRunSnapshot[]
  summary: ReturnType<typeof summarizeStatusChecks>
  auth: {
    authEnabled: boolean
    hasPassword: boolean
    hasPasskeys: boolean
    passkeyCount: number
  }
  encryption: {
    configured: boolean
    needsExportAck: boolean
    encryptionInUse: boolean
    keyCount: number
    recoveryRecipientCount: number
    activeKeyExportAcknowledged: boolean
    compromisedKeyCount: number
  }
  instanceBackup: {
    configCount: number
    enabledCount: number
    withPassphraseCount: number
    lastSuccess: {
      configId: string
      configName: string
      historyId: string
      startTime: string
      endTime: string | null
      artifactPath: string | null
      ageDays: number
    } | null
  }
  notifications: {
    failureWebhookConfigured: boolean
  }
  apiTokens: {
    activeCount: number
    remoteExecCount: number
  }
  backups: {
    total: number
    enabled: number
    encryptedOrPeerCount: number
    failedLast24h: number
    overdueSchedules: { id: string; name: string }[]
  }
  restores: {
    lastSuccess: {
      id: string
      historyId: string | null
      configId: string
      startTime: string
      ageDays: number
      target: RestoreTargetSummary | null
    } | null
  }
  restoreTests: {
    scheduledConfigs: Array<{ id: string; name: string; intervalDays: number }>
    failedConfigs: Array<{ id: string; name: string; summary: string | null }>
    unavailableConfigs: Array<{ id: string; name: string; reason: string }>
    lastSuccess: { verifyId: string; configId: string; startTime: string; ageDays: number } | null
  }
  servers: {
    total: number
    passwordOnlyCount: number
  }
  cookieSecure: boolean
  disk: {
    storage: { path: string; freeBytes: number | null; totalBytes: number }
    tmp: { path: string; freeBytes: number | null; totalBytes: number }
  }
  /** Latest release + affecting advisories; null when the check is off/unknown. */
  update: {
    available: boolean
    latest: string | null
    htmlUrl: string | null
    current: string | null
    advisories: SecurityAdvisory[]
  } | null
  checks: ReturnType<typeof buildStatusChecks>
}

/** Shared snapshot for GET /api/status and MCP get_status. */
export async function loadOperatorStatus(): Promise<OperatorStatusPayload> {
  const [
    passwordHash,
    passkeyCount,
    encryption,
    allConfigs,
    allServers,
    tokens,
    webhookRow,
    failedRecent,
    lastRestoreRow,
    latestRestoreTestOk,
    latestRestoreTestRows,
    timeZone,
    verifyIntervals,
  ] = await Promise.all([
    getPasswordHash(),
    countPasskeys(),
    getEncryptionKeyStatus(),
    db.query.backupConfigs.findMany({
      columns: {
        id: true,
        name: true,
        enabled: true,
        sourceType: true,
        enableEncryption: true,
        enableDedup: true,
        destinationKind: true,
        instanceBackupPassphrase: true,
        schedule: true,
        createdAt: true,
        copyOfConfigId: true,
        restoreTestIntervalDays: true,
      },
    }),
    db.query.servers.findMany({
      columns: {
        id: true,
        authType: true,
        privateKey: true,
        sshKeyId: true,
        systemKeyPath: true,
      },
    }),
    listApiTokens(false),
    db.query.settings.findFirst({
      where: eq(settings.key, FAILURE_WEBHOOK_URL_KEY),
    }),
    db.query.backupHistory.findMany({
      where: and(
        eq(backupHistory.status, 'failed'),
        gte(backupHistory.startTime, new Date(Date.now() - 24 * 60 * 60 * 1000)),
        // A failed run recovered by a later successful retry is no longer a
        // recent failure. Pending/scheduled ones still count (no warning-only
        // bucket exists in the status snapshot).
        or(
          isNull(backupHistory.retryState),
          ne(backupHistory.retryState, 'recovered')
        )
      ),
      columns: { id: true },
    }),
    db.query.restoreRuns.findFirst({
      where: eq(restoreRuns.status, 'success'),
      orderBy: [desc(restoreRuns.startTime)],
      columns: {
        id: true,
        historyId: true,
        configId: true,
        startTime: true,
        targetSummary: true,
      },
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.kind, 'restore_test'),
        eq(verifyRuns.status, 'ok')
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { id: true, configId: true, startTime: true, endTime: true },
    }),
    (async () => {
      const ranked = db.$with('status_restore_test_latest').as(
        db
          .select({
            id: verifyRuns.id,
            configId: verifyRuns.configId,
            status: verifyRuns.status,
            result: verifyRuns.result,
            errorMessage: verifyRuns.errorMessage,
            startTime: verifyRuns.startTime,
            endTime: verifyRuns.endTime,
            rank: sql<number>`row_number() over (
              partition by ${verifyRuns.configId}
              order by ${verifyRuns.startTime} desc, rowid desc
            )`.as('rank'),
          })
          .from(verifyRuns)
          .where(
            and(
              eq(verifyRuns.kind, 'restore_test'),
              inArray(verifyRuns.status, ['ok', 'failed', 'unavailable'])
            )
          )
      )
      return db
        .with(ranked)
        .select({
          id: ranked.id,
          configId: ranked.configId,
          status: ranked.status,
          result: ranked.result,
          errorMessage: ranked.errorMessage,
          startTime: ranked.startTime,
          endTime: ranked.endTime,
        })
        .from(ranked)
        .where(eq(ranked.rank, 1))
    })(),
    getAppTimezone(),
    readDedupVerifyIntervals(db),
  ])

  const hasPassword = Boolean(passwordHash)
  const authEnabled = hasPassword || passkeyCount > 0

  const instanceConfigs = allConfigs.filter(
    (c) => c.sourceType === 'lazybackup_instance'
  )
  const instanceIds = instanceConfigs.map((c) => c.id)

  let lastSuccess: OperatorStatusPayload['instanceBackup']['lastSuccess'] = null

  if (instanceIds.length > 0) {
    const row = await db.query.backupHistory.findFirst({
      where: and(
        eq(backupHistory.status, 'success'),
        inArray(backupHistory.configId, instanceIds)
      ),
      orderBy: [desc(backupHistory.startTime)],
      with: {
        backupConfig: { columns: { name: true } },
      },
    })
    if (row) {
      const ageDays = daysSince(row.startTime) ?? 0
      lastSuccess = {
        configId: row.configId,
        configName: row.backupConfig?.name || 'Instance backup',
        historyId: row.id,
        startTime: new Date(row.startTime).toISOString(),
        endTime: row.endTime ? new Date(row.endTime).toISOString() : null,
        artifactPath: row.artifactPath ?? null,
        ageDays,
      }
    }
  }

  const passwordOnlyCount = allServers.filter((s) => {
    if (s.authType !== 'password') return false
    const hasKey =
      Boolean(s.privateKey?.trim()) ||
      Boolean(s.sshKeyId) ||
      Boolean(s.systemKeyPath?.trim())
    return !hasKey
  }).length

  // authorize_keys hands out a shell too, so it counts as remote access.
  const remoteExecCount = tokens.filter(
    (t) =>
      t.permissions.includes('remote_exec') || t.permissions.includes('authorize_keys')
  ).length

  const encryptedOrPeerCount = allConfigs.filter(
    (c) => c.enableEncryption || c.destinationKind === 'peer'
  ).length

  // Copies have no schedule of their own (they follow the parent): an overdue
  // cron check on the placeholder would be a false alarm.
  const enabledConfigs = allConfigs.filter((c) => c.enabled && !c.copyOfConfigId)
  const enabledIds = enabledConfigs.map((c) => c.id)
  const [latestRuns, lastSuccessEnds] = await Promise.all([
    listLatestRunsByConfig(enabledIds),
    listLastSuccessEndByConfig(enabledIds),
  ])
  const now = new Date()
  const overdueSchedules = enabledConfigs
    .filter((c) =>
      isBackupOverdue(
        c,
        {
          latestRun: latestRuns.get(c.id) ?? null,
          lastSuccessEndedAt: lastSuccessEnds.get(c.id) ?? null,
        },
        now,
        timeZone
      )
    )
    .map((c) => ({ id: c.id, name: c.name }))

  const activeKey = encryption.keys.find((k) => k.status === 'active')
  const compromisedKeyCount = encryption.keys.filter(
    (k) => k.status === 'compromised'
  ).length
  const lastRestoreAgeDays = lastRestoreRow
    ? daysSince(lastRestoreRow.startTime)
    : null
  const lastRestoreTestAgeDays = latestRestoreTestOk
    ? daysSince(latestRestoreTestOk.startTime)
    : null
  const effectiveRestoreAgeDays =
    lastRestoreAgeDays == null
      ? lastRestoreTestAgeDays
      : lastRestoreTestAgeDays == null
        ? lastRestoreAgeDays
        : Math.min(lastRestoreAgeDays, lastRestoreTestAgeDays)

  const scheduledRestoreTestConfigs = allConfigs
    .filter((c) => c.enabled && (c.restoreTestIntervalDays ?? 0) > 0)
    .map((c) => ({
      id: c.id,
      name: c.name,
      intervalDays: c.restoreTestIntervalDays ?? 0,
    }))
  const restoreTestFailedConfigs: OperatorStatusPayload['restoreTests']['failedConfigs'] = []
  const restoreTestUnavailableConfigs: OperatorStatusPayload['restoreTests']['unavailableConfigs'] = []
  const scheduledIds = new Set(scheduledRestoreTestConfigs.map((c) => c.id))
  for (const row of latestRestoreTestRows) {
    const config = allConfigs.find((c) => c.id === row.configId)
    if (!config) continue
    if (row.status === 'failed') {
      let summary: string | null = row.errorMessage?.trim() || null
      try {
        const parsed = row.result ? JSON.parse(row.result) : null
        if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string') {
          summary = parsed.summary
        }
      } catch {
        // keep errorMessage
      }
      restoreTestFailedConfigs.push({ id: config.id, name: config.name, summary })
    } else if (row.status === 'unavailable' && scheduledIds.has(row.configId)) {
      let reason = row.errorMessage?.trim() || 'Not available on this host'
      try {
        const parsed = row.result ? JSON.parse(row.result) : null
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.unavailableReason === 'string' &&
          parsed.unavailableReason.trim()
        ) {
          reason = parsed.unavailableReason.trim()
        }
      } catch {
        // keep errorMessage
      }
      restoreTestUnavailableConfigs.push({ id: config.id, name: config.name, reason })
    }
  }
  const restoreTestSummary: OperatorStatusPayload['restoreTests'] = {
    scheduledConfigs: scheduledRestoreTestConfigs,
    failedConfigs: restoreTestFailedConfigs,
    unavailableConfigs: restoreTestUnavailableConfigs,
    lastSuccess: latestRestoreTestOk
      ? {
          verifyId: latestRestoreTestOk.id,
          configId: latestRestoreTestOk.configId,
          startTime: new Date(latestRestoreTestOk.startTime).toISOString(),
          ageDays: lastRestoreTestAgeDays ?? 0,
        }
      : null,
  }

  const dedupConfigs = allConfigs.filter((c) => c.enableDedup)
  const gcSkips = await loadChunkGcSkips()
  const chunkGcSkips = allConfigs.flatMap((config) => {
    const skip = gcSkips[config.id]
    return skip && skip.count >= CHUNK_GC_SKIP_WARN_AFTER
      ? [{ id: config.id, name: config.name, ...skip }]
      : []
  })
  const dedupVerifyProblems: Array<{ id: string; name: string }> = []
  const dedupVerifyUnchecked: Array<{ id: string; name: string }> = []
  if (dedupConfigs.length > 0) {
    const dedupIds = dedupConfigs.map((c) => c.id)
    const finishedChecks = await db
      .select({
        configId: verifyRuns.configId,
        status: verifyRuns.status,
        startTime: verifyRuns.startTime,
      })
      .from(verifyRuns)
      .where(
        and(
          inArray(verifyRuns.configId, dedupIds),
          eq(verifyRuns.kind, 'verify'),
          inArray(verifyRuns.status, ['ok', 'problems'])
        )
      )
      .orderBy(desc(verifyRuns.startTime), desc(sql`rowid`))
    const latestStatusByConfig = new Map<string, string>()
    const checkedIds = new Set<string>()
    for (const row of finishedChecks) {
      checkedIds.add(row.configId)
      if (!latestStatusByConfig.has(row.configId)) {
        latestStatusByConfig.set(row.configId, row.status)
      }
    }
    const thirtyDaysAgo = now.getTime() - 30 * 24 * 60 * 60 * 1000
    for (const config of dedupConfigs) {
      if (latestStatusByConfig.get(config.id) === 'problems') {
        dedupVerifyProblems.push({ id: config.id, name: config.name })
      }
      const createdAtMs = config.createdAt
        ? new Date(config.createdAt).getTime()
        : Number.NaN
      if (
        !checkedIds.has(config.id) &&
        Number.isFinite(createdAtMs) &&
        createdAtMs < thirtyDaysAgo
      ) {
        dedupVerifyUnchecked.push({ id: config.id, name: config.name })
      }
    }
  }

  const disk = await gatherDiskSpaceSnapshot()
  const diskSnapshot = {
    storage: {
      path: disk.storage.info?.path ?? disk.storage.path,
      freeBytes: disk.storage.info?.freeBytes ?? null,
      totalBytes: disk.storage.info?.totalBytes ?? 0,
    },
    tmp: {
      path: disk.tmp.info?.path ?? disk.tmp.path,
      freeBytes: disk.tmp.info?.freeBytes ?? null,
      totalBytes: disk.tmp.info?.totalBytes ?? 0,
    },
  }

  const snapshot: StatusSnapshot = {
    auth: {
      authEnabled,
      authSetupCompleted: true,
      hasPassword,
      passkeyCount,
    },
    encryption: {
      configured: encryption.configured,
      needsExportAck: encryption.needsExportAck,
      encryptionInUse: encryption.encryptionInUse,
      keyCount: encryption.keys.length,
      recoveryRecipientCount: encryption.recoveryRecipients.length,
      activeKeyExportAcknowledged: Boolean(activeKey?.exportAcknowledgedAt),
      compromisedKeyCount,
    },
    instanceBackup: {
      configCount: instanceConfigs.length,
      enabledCount: instanceConfigs.filter((c) => c.enabled).length,
      withPassphraseCount: instanceConfigs.filter((c) =>
        Boolean(c.instanceBackupPassphrase?.trim())
      ).length,
      lastSuccessAgeDays: lastSuccess?.ageDays ?? null,
    },
    notifications: {
      failureWebhookConfigured: Boolean(webhookRow?.value?.trim()),
    },
    apiTokens: {
      activeCount: tokens.length,
      remoteExecCount,
    },
    backups: {
      total: allConfigs.length,
      enabled: allConfigs.filter((c) => c.enabled).length,
      encryptedOrPeerCount,
      failedLast24h: failedRecent.length,
      overdueSchedules,
    },
    restores: {
      lastSuccessAgeDays: effectiveRestoreAgeDays,
    },
    restoreTests: {
      scheduledConfigs: scheduledRestoreTestConfigs.length,
      failedConfigs: restoreTestFailedConfigs,
      unavailableConfigs: restoreTestUnavailableConfigs,
      lastSuccessAgeDays: lastRestoreTestAgeDays,
    },
    chunkGcSkips,
    scheduler: getSchedulerStatus(),
    dedupVerify: {
      dedupConfigCount: dedupConfigs.length,
      problemConfigs: dedupVerifyProblems,
      uncheckedConfigs: dedupVerifyUnchecked,
      schedulingOff: !dedupVerifySchedulingEnabled(verifyIntervals),
    },
    servers: {
      total: allServers.length,
      passwordOnlyCount,
    },
    cookieSecure: sessionCookieSecure(),
    disk: diskSnapshot,
  }

  try {
    const info = await getAppUpdateInfo()
    if (info.status === 'ok') {
      snapshot.update = {
        // A release without a URL cannot be linked from the checklist.
        available: info.updateAvailable && Boolean(info.htmlUrl),
        latest: info.latest,
        htmlUrl: info.htmlUrl,
        current: info.current,
        advisories: info.advisories,
      }
    }
  } catch {
    // GitHub / network must never fail Status
  }

  const checks = buildStatusChecks(snapshot)
  const summary = summarizeStatusChecks(checks)

  return {
    generatedAt: new Date().toISOString(),
    timezone: timeZone,
    queuedRuns: getQueuedRuns(),
    summary,
    auth: {
      authEnabled,
      hasPassword,
      hasPasskeys: passkeyCount > 0,
      passkeyCount,
    },
    encryption: {
      configured: encryption.configured,
      needsExportAck: encryption.needsExportAck,
      encryptionInUse: encryption.encryptionInUse,
      keyCount: encryption.keys.length,
      recoveryRecipientCount: encryption.recoveryRecipients.length,
      activeKeyExportAcknowledged: Boolean(activeKey?.exportAcknowledgedAt),
      compromisedKeyCount,
    },
    instanceBackup: {
      configCount: instanceConfigs.length,
      enabledCount: instanceConfigs.filter((c) => c.enabled).length,
      withPassphraseCount: instanceConfigs.filter((c) =>
        Boolean(c.instanceBackupPassphrase?.trim())
      ).length,
      lastSuccess,
    },
    notifications: {
      failureWebhookConfigured: Boolean(webhookRow?.value?.trim()),
    },
    apiTokens: {
      activeCount: tokens.length,
      remoteExecCount,
    },
    backups: {
      total: allConfigs.length,
      enabled: allConfigs.filter((c) => c.enabled).length,
      encryptedOrPeerCount,
      failedLast24h: failedRecent.length,
      overdueSchedules,
    },
    restores: {
      lastSuccess: lastRestoreRow
        ? {
            id: lastRestoreRow.id,
            historyId: lastRestoreRow.historyId,
            configId: lastRestoreRow.configId,
            startTime: new Date(lastRestoreRow.startTime).toISOString(),
            ageDays: lastRestoreAgeDays ?? 0,
            target: parseRestoreTargetSummary(lastRestoreRow.targetSummary),
          }
        : null,
    },
    restoreTests: restoreTestSummary,
    servers: {
      total: allServers.length,
      passwordOnlyCount,
    },
    cookieSecure: sessionCookieSecure(),
    disk: diskSnapshot,
    update: snapshot.update
      ? {
          available: snapshot.update.available,
          latest: snapshot.update.latest,
          htmlUrl: snapshot.update.htmlUrl,
          current: snapshot.update.current ?? null,
          advisories: snapshot.update.advisories ?? [],
        }
      : null,
    checks,
  }
}
