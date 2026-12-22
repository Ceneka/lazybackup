import { findExactDestinationConflict } from '@/lib/backup/destination-guard'
import { copyOfConfigIdChangeIssue } from '@/lib/backup/linked-copy'
import { assertLinkedCopyRules, assertParentCanKeepCopies } from '@/lib/backup/linked-copy-rules'
import {
  assertSavableLocalDestination,
  localSourceChangeRequiresRemoteExec,
  localSourceRequiresRemoteExec,
} from '@/lib/backup/local-paths'
import { restoreRequestIsRetarget } from '@/lib/backup/restore-target'
import { effectiveRestoreConfig, parseRestoreSnapshot } from '@/lib/backup/restore-snapshot'
import { buildRestoreTargetSummary } from '@/lib/backup/restore-target-summary'
import {
  RESTORE_TRIGGER_MCP,
  startRestoreJob,
} from '@/lib/backup/restore-runs'
import { cancelRestore } from '@/lib/backup/restore-control'
import { beginRestore } from '@/lib/backup/concurrent-run'
import { backupConfigSchema, retentionPolicySchema } from '@/lib/backup/schema'
import { assertCanSetRestoreTestImage } from '@/lib/auth/permissions'
import { assertTransferServersHaveKeys } from '@/lib/backup/assert-transfer-keys'
import { cancelRun } from '@/lib/backup/run-control'
import { restoreDatabaseBackup, restoreDockerVolumeBackup, restoreGitRepoBackup, restorePathBackup } from '@/lib/backup'
import { listHistoryFiles } from '@/lib/backup/file-browser'
import { normalizeSelectionPaths } from '@/lib/backup/archive-content'
import {
  READ_ONLY_DENIED,
  REMOTE_EXEC_DENIED,
  assertCanBackUpLocalSource,
  assertCanRetargetLifecycleCommands,
  assertCanRetargetRestore,
  assertCanSetLifecycleCommands,
} from '@/lib/auth/permissions'
import { writeAuditLog, type AuditActor } from '@/lib/auth/audit'
import { attachLastValidation, validateBackupConfig } from '@/lib/backup/validate'
import { artifactDamageForRow } from '@/lib/backup/artifact-damage'
import {
  VERIFY_TRIGGER_MCP,
  loadVerifyConfig,
  startRepairJob,
  startRestoreTestJob,
  startVerifyJob,
  getVerifyRunView,
} from '@/lib/backup/verify-runs'
import {
  previewRetention,
  retentionPolicyFromConfig,
} from '@/lib/backup/retention-preview'
import { toS3ProfileConfig } from '@/lib/backup/destination-prep'
import { loadOperatorStatus } from '@/lib/status/load-status'
import { PeerRecallPendingError, peerRecallWaitingResponse } from '@/lib/peer/recall'
import { deliveryStateForHistoryRow } from '@/lib/peer/delivery-state'
import { listPeerRunObjectKeysByHistory } from '@/lib/peer/run-objects'
import { publicPeerColumns } from '@/lib/api/history-query'
import { redactBackup, redactS3, redactServer } from '@/lib/api/redact'
import { db } from '@/lib/db'
import {
  backupConfigs,
  backupHistory,
  restoreRuns,
  s3Profiles,
  servers,
  sshKeys,
} from '@/lib/db/schema'
import { scheduleBackup, stopBackup } from '@/lib/scheduler'
import { execRemoteCommand } from '@/lib/ssh/exec-remote'
import { convertServerToKeyAuth } from '@/lib/ssh/convert-to-key'
import {
  serverInputSchema,
  validateServerCredentials,
  validateSshKeyMaterial,
} from '@/lib/ssh/key-validate'
import { claimSshKey } from '@/lib/ssh/provisional-keys'
import { and, desc, eq, or } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { z } from 'zod'

const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const

const LOG_TRUNCATE = 4000

export function truncateLog(log: string | null | undefined, max = LOG_TRUNCATE): string | null {
  if (!log) return null
  if (log.length <= max) return log
  return `${log.slice(0, max)}\n…[truncated ${log.length - max} chars]`
}

function jsonResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  }
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true as const,
  }
}

async function audited<T>(
  actor: AuditActor | undefined,
  action: string,
  detail: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  try {
    const result = await fn()
    await writeAuditLog(actor, action, { detail, ok: true })
    return result
  } catch (error) {
    await writeAuditLog(actor, action, {
      detail: detail ? `${detail}: ${error instanceof Error ? error.message : 'error'}` : undefined,
      ok: false,
    })
    throw error
  }
}

function redactS3ForMcp<T extends Record<string, unknown>>(profile: T) {
  return redactS3(profile, { maskAccessKeyId: true })
}

function redactBackupForMcp(config: Record<string, unknown>) {
  const copy = attachLastValidation(redactBackup(config) as Record<string, unknown>)
  for (const key of ['sourceS3Profile', 'destinationS3Profile'] as const) {
    const profile = copy[key]
    if (profile && typeof profile === 'object') {
      const p = profile as Record<string, unknown>
      if (typeof p.accessKeyId === 'string' && p.accessKeyId.length > 0 && !String(p.accessKeyId).endsWith('…')) {
        p.accessKeyId = `${String(p.accessKeyId).slice(0, 4)}…`
      }
    }
  }
  return copy
}

export type McpOpsContext = {
  actor?: AuditActor
  /** Browser session / unlocked = true; Bearer only when token has remote_exec */
  canRemoteExec: boolean
  /** Session/unlocked always; Bearer false when token has read_only. */
  canWrite: boolean
  /** Auth audience. Bearer omits live DB passwords from get_container_db_hints. */
  via?: 'unlocked' | 'session' | 'bearer' | 'none'
}

function denyIfReadOnly(ctx: McpOpsContext) {
  if (ctx.canWrite === false) {
    return errorResult(READ_ONLY_DENIED)
  }
  return null
}

function assertMcpCanSetLifecycleCommands(
  ctx: McpOpsContext,
  incoming: {
    preBackupCommands?: string | null
    postBackupCommands?: string | null
    onFailureCommands?: string | null
  },
  existing?: {
    preBackupCommands?: string | null
    postBackupCommands?: string | null
    onFailureCommands?: string | null
  }
) {
  assertCanSetLifecycleCommands(
    {
      authorized: true,
      via: ctx.canRemoteExec ? 'session' : 'bearer',
      apiToken: ctx.canRemoteExec ? undefined : { permissions: [] },
    },
    incoming,
    existing
  )
}

function assertMcpCanSetRestoreTestImage(
  ctx: McpOpsContext,
  incoming: string | null | undefined,
  existing?: string | null
) {
  assertCanSetRestoreTestImage(
    {
      authorized: true,
      via: ctx.canRemoteExec ? 'session' : 'bearer',
      apiToken: ctx.canRemoteExec ? undefined : { permissions: [] },
    },
    incoming,
    existing
  )
}

function assertMcpCanRetargetLifecycleCommands(
  ctx: McpOpsContext,
  incoming: {
    preBackupCommands?: string | null
    postBackupCommands?: string | null
    onFailureCommands?: string | null
  },
  existing: {
    preBackupCommands?: string | null
    postBackupCommands?: string | null
    onFailureCommands?: string | null
  },
  sourceEndpointChanged: boolean
) {
  assertCanRetargetLifecycleCommands(
    {
      authorized: true,
      via: ctx.canRemoteExec ? 'session' : 'bearer',
      apiToken: ctx.canRemoteExec ? undefined : { permissions: [] },
    },
    incoming,
    existing,
    sourceEndpointChanged
  )
}

function assertMcpCanBackUpLocalSource(
  ctx: McpOpsContext,
  outsideBackupStorage: boolean
) {
  assertCanBackUpLocalSource(
    {
      authorized: true,
      via: ctx.canRemoteExec ? 'session' : 'bearer',
      apiToken: ctx.canRemoteExec ? undefined : { permissions: [] },
    },
    outsideBackupStorage
  )
}

function assertMcpCanRetargetRestore(ctx: McpOpsContext, retargets: boolean) {
  assertCanRetargetRestore(
    {
      authorized: true,
      via: ctx.canRemoteExec ? 'session' : 'bearer',
      apiToken: ctx.canRemoteExec ? undefined : { permissions: [] },
    },
    retargets
  )
}

export async function listBackupsOp(_ctx: McpOpsContext) {
  const configs = await db.query.backupConfigs.findMany({
    with: backupWithEndpoints,
  })
  return jsonResult(configs.map((c) => redactBackupForMcp(c as unknown as Record<string, unknown>)))
}

export async function getBackupOp(_ctx: McpOpsContext, id: string) {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: backupWithEndpoints,
  })
  if (!config) return errorResult(`Backup not found: ${id}`)
  return jsonResult(redactBackupForMcp(config as unknown as Record<string, unknown>))
}

export async function createBackupOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_backup', undefined, async () => {
    const validatedData = backupConfigSchema.parse(input)
    assertSavableLocalDestination(validatedData)
    await assertLinkedCopyRules(validatedData)
    assertMcpCanSetLifecycleCommands(ctx, validatedData)
    assertMcpCanSetRestoreTestImage(ctx, validatedData.restoreTestImage)
    assertMcpCanBackUpLocalSource(ctx, localSourceRequiresRemoteExec(validatedData))
    await assertTransferServersHaveKeys(validatedData)
    const conflictingBackup = await findExactDestinationConflict(
      validatedData.destinationPath,
      undefined,
      {
        destinationKind: validatedData.destinationKind,
        destinationServerId: validatedData.destinationServerId,
        destinationS3ProfileId: validatedData.destinationS3ProfileId,
        destinationPeerId: validatedData.destinationPeerId,
      }
    )
    if (conflictingBackup) {
      throw new Error(
        `Destination path is already used by backup "${conflictingBackup.name}"`
      )
    }

    const newConfig = {
      id: nanoid(),
      ...validatedData,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    await db.insert(backupConfigs).values(newConfig)

    const completeConfig = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, newConfig.id),
      with: backupWithEndpoints,
    })
    if (completeConfig?.enabled) {
      await scheduleBackup(completeConfig)
    }
    return jsonResult({
      created: redactBackupForMcp(completeConfig as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to create backup')
  )
}

export async function updateBackupOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_backup', id, async () => {
    const existing = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
    })
    if (!existing) throw new Error(`Backup not found: ${id}`)
    // A copy is never re-parented; keep the stored parent when the caller omits it.
    const rawInput =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : null
    const rawCopyOf = rawInput?.copyOfConfigId
    const copyChange = copyOfConfigIdChangeIssue(
      existing.copyOfConfigId,
      rawCopyOf as string | null | undefined
    )
    if (copyChange) throw new Error(copyChange.message)
    // The create schema requires a schedule unless `copyOfConfigId` is present,
    // and a partial update of a copy may not send it: inject the stored parent
    // before parsing (a different value is still rejected above).
    // Same for enableDedup: an omitted flag keeps the stored value instead of
    // taking the new-backup default (which could flip an existing config).
    const withCopyOf =
      rawInput && existing.copyOfConfigId && rawCopyOf === undefined
        ? { ...rawInput, copyOfConfigId: existing.copyOfConfigId }
        : input
    let inputToParse =
      rawInput && rawInput.enableDedup === undefined
        ? { ...(withCopyOf as Record<string, unknown>), enableDedup: Boolean(existing.enableDedup) }
        : withCopyOf
    // preserveMetadata: omitted keeps the stored value; null resets to false
    // (same partial-update rule as REST PUT).
    if (rawInput && rawInput.preserveMetadata === undefined) {
      inputToParse = {
        ...(inputToParse as Record<string, unknown>),
        preserveMetadata: Boolean(existing.preserveMetadata),
      }
    } else if (rawInput && rawInput.preserveMetadata === null) {
      inputToParse = {
        ...(inputToParse as Record<string, unknown>),
        preserveMetadata: false,
      }
    }
    const validatedData = backupConfigSchema.parse(inputToParse)
    assertSavableLocalDestination(validatedData)
    await assertLinkedCopyRules({
      ...validatedData,
      copyOfConfigId: existing.copyOfConfigId,
      copyId: id,
    })
    await assertParentCanKeepCopies({
      id,
      destinationKind: validatedData.destinationKind,
    })
    assertMcpCanSetLifecycleCommands(ctx, validatedData, existing)
    assertMcpCanSetRestoreTestImage(
      ctx,
      rawInput && Object.prototype.hasOwnProperty.call(rawInput, 'restoreTestImage')
        ? validatedData.restoreTestImage
        : undefined,
      existing.restoreTestImage
    )
    assertMcpCanBackUpLocalSource(
      ctx,
      localSourceChangeRequiresRemoteExec({ previous: existing, next: validatedData })
    )
    const sourceEndpointChanged =
      (validatedData.sourceKind ?? 'server') !== (existing.sourceKind ?? 'server') ||
      (validatedData.serverId ?? null) !== (existing.serverId ?? null)
    assertMcpCanRetargetLifecycleCommands(
      ctx,
      validatedData,
      existing,
      sourceEndpointChanged
    )
    await assertTransferServersHaveKeys(validatedData)

    const conflictingBackup = await findExactDestinationConflict(
      validatedData.destinationPath,
      id,
      {
        destinationKind: validatedData.destinationKind,
        destinationServerId: validatedData.destinationServerId,
        destinationS3ProfileId: validatedData.destinationS3ProfileId,
        destinationPeerId: validatedData.destinationPeerId,
      }
    )
    if (conflictingBackup) {
      throw new Error(
        `Destination path is already used by backup "${conflictingBackup.name}"`
      )
    }

    // GET redacts secrets, so a full-config update round-trips blank values.
    // Keep the stored one when blank; clear it when the source type stops using it.
    const dbPassword =
      validatedData.sourceType === 'database' && validatedData.dbEngine !== 'sqlite'
        ? validatedData.dbPassword && String(validatedData.dbPassword).trim()
          ? validatedData.dbPassword
          : existing.dbPassword ?? null
        : null
    const instanceBackupPassphrase =
      validatedData.sourceType === 'lazybackup_instance'
        ? validatedData.instanceBackupPassphrase &&
          String(validatedData.instanceBackupPassphrase).trim()
          ? validatedData.instanceBackupPassphrase
          : existing.instanceBackupPassphrase ?? null
        : null

    stopBackup(id)
    await db
      .update(backupConfigs)
      .set({
        ...validatedData,
        copyOfConfigId: existing.copyOfConfigId ?? null,
        dbPassword,
        instanceBackupPassphrase,
        lastValidatedAt: null,
        lastValidationOk: null,
        lastValidationChecks: null,
        updatedAt: new Date(),
      })
      .where(eq(backupConfigs.id, id))

    const updated = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: backupWithEndpoints,
    })
    if (updated?.enabled && !updated.copyOfConfigId) {
      await scheduleBackup(updated)
    }
    return jsonResult({
      updated: redactBackupForMcp(updated as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to update backup')
  )
}

export async function deleteBackupOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_backup', id, async () => {
    const existing = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
    })
    if (!existing) throw new Error(`Backup not found: ${id}`)
    stopBackup(id)
    // Copies belong to the parent: delete them (and queue their peer deletes)
    // before the parent row goes away.
    const copies = await db.query.backupConfigs.findMany({
      where: eq(backupConfigs.copyOfConfigId, id),
      columns: { id: true },
    })
    for (const copy of copies) {
      stopBackup(copy.id)
      try {
        const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention')
        await enqueuePeerDeletesForConfig(copy.id)
      } catch (peerError) {
        console.warn('Failed to queue peer deletes for linked copy:', peerError)
      }
    }
    if (copies.length > 0) {
      await db.delete(backupConfigs).where(eq(backupConfigs.copyOfConfigId, id))
    }
    try {
      const { enqueuePeerDeletesForConfig } = await import('@/lib/peer/retention')
      await enqueuePeerDeletesForConfig(id)
    } catch (peerError) {
      console.warn('Failed to queue peer deletes for backup config:', peerError)
    }
    await db.delete(backupConfigs).where(eq(backupConfigs.id, id))
    try {
      const { removeDedupCatalog } = await import('@/lib/dedup/catalog')
      await removeDedupCatalog(id)
      for (const copy of copies) await removeDedupCatalog(copy.id)
    } catch (catalogError) {
      console.warn('Failed to remove dedup source catalog:', catalogError)
    }
    try {
      const { removeDedupIndexCache } = await import('@/lib/dedup/index-cache')
      await removeDedupIndexCache(id)
      for (const copy of copies) await removeDedupIndexCache(copy.id)
    } catch (cacheError) {
      console.warn('Failed to remove dedup index cache:', cacheError)
    }
    try {
      const { markBackupDestinationSummaryDirty } = await import(
        '@/lib/backup/storage-stats'
      )
      markBackupDestinationSummaryDirty(id)
      for (const copy of copies) markBackupDestinationSummaryDirty(copy.id)
    } catch (dirtyError) {
      console.warn('Failed to mark destination summary dirty:', dirtyError)
    }
    return jsonResult({ deleted: true, id, name: existing.name, copiesDeleted: copies.length })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to delete backup')
  )
}

export async function runBackupOp(ctx: McpOpsContext, id: string) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'run_backup', id, async () => {
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
    })
    if (!config) throw new Error(`Backup not found: ${id}`)

    // Normal runs and linked copies share the start locks; a copy picks the
    // parent's latest successful artifact and fails with a clear message when
    // there is none.
    const { startBackup } = await import('@/lib/backup')
    const historyId = await startBackup(config.id)
    return jsonResult({
      success: true,
      message: 'Backup started',
      historyId,
      backupName: config.name,
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to run backup')
  )
}

/**
 * Stop a running backup (same in-process registry as
 * `POST /api/history/:id/cancel`). The run ends `failed` with
 * "Cancelled by user" and no failure webhook.
 */
export async function cancelRunOp(ctx: McpOpsContext, id: string) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'cancel_run', id, async () => {
    const entry = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      columns: { id: true, status: true, configId: true },
    })
    if (!entry) throw new Error(`History entry not found: ${id}`)
    if (entry.status !== 'running') throw new Error('Run already finished; nothing to cancel')
    if (!cancelRun(id)) {
      throw new Error(
        'This run is not active in this process (started before a restart or by another instance); it cannot be cancelled from here'
      )
    }
    return jsonResult({
      success: true,
      message: 'Cancellation requested',
      historyId: id,
      configId: entry.configId,
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to cancel run')
  )
}

/**
 * Stop a running restore (same in-process registry as
 * `POST /api/restores/:id/cancel`).
 */
export async function cancelRestoreOp(ctx: McpOpsContext, id: string) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'cancel_restore', id, async () => {
    const entry = await db.query.restoreRuns.findFirst({
      where: eq(restoreRuns.id, id),
      columns: { id: true, status: true, historyId: true, configId: true },
    })
    if (!entry) throw new Error(`Restore not found: ${id}`)
    if (entry.status !== 'running') {
      throw new Error('Restore already finished; nothing to cancel')
    }
    if (!cancelRestore(id)) {
      throw new Error(
        'This restore is not active in this process (started before a restart or by another instance); it cannot be cancelled from here'
      )
    }
    return jsonResult({
      success: true,
      message: 'Cancellation requested',
      restoreId: id,
      historyId: entry.historyId,
      configId: entry.configId,
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to cancel restore')
  )
}

export async function toggleBackupOp(ctx: McpOpsContext, id: string, enabled?: boolean) {  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'toggle_backup', id, async () => {
    const current = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: backupWithEndpoints,
    })
    if (!current) throw new Error(`Backup not found: ${id}`)

    const newEnabled = typeof enabled === 'boolean' ? enabled : !current.enabled
    await db
      .update(backupConfigs)
      .set({ enabled: newEnabled, updatedAt: new Date() })
      .where(eq(backupConfigs.id, id))

    if (newEnabled) {
      await scheduleBackup({ ...current, enabled: true })
    } else {
      stopBackup(id)
    }

    const updated = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      with: backupWithEndpoints,
    })
    return jsonResult(redactBackupForMcp(updated as unknown as Record<string, unknown>))
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to toggle backup')
  )
}

export async function listHistoryOp(
  _ctx: McpOpsContext,
  opts: { limit?: number; configId?: string; status?: string }
) {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 20))
  const conditions = []
  if (opts.configId) conditions.push(eq(backupHistory.configId, opts.configId))
  if (opts.status === 'running' || opts.status === 'success' || opts.status === 'failed') {
    conditions.push(eq(backupHistory.status, opts.status))
  }

  const rows = await db.query.backupHistory.findMany({
    where: conditions.length ? and(...conditions) : undefined,
    with: {
      backupConfig: {
        columns: {
          id: true,
          name: true,
          sourceType: true,
          destinationKind: true,
          destinationPeerId: true,
        },
        with: {
          destinationPeer: { columns: publicPeerColumns },
        },
      },
    },
    orderBy: [desc(backupHistory.startTime)],
    limit,
  })

  const trackedByHistory = await listPeerRunObjectKeysByHistory(
    rows
      .filter((row) => typeof row.artifactPath === 'string' && row.artifactPath.startsWith('peer://'))
      .map((row) => row.id)
  ).catch(() => new Map<string, string[]>())

  return jsonResult(
    rows.map((row) => ({
      ...row,
      artifactDamage: artifactDamageForRow(row),
      deliveryState: deliveryStateForHistoryRow({
        ...row,
        trackedObjectKeys: trackedByHistory.get(row.id),
      }),
      logOutput: truncateLog(row.logOutput),
    }))
  )
}

export async function getHistoryOp(_ctx: McpOpsContext, id: string) {
  const row = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, id),
    with: {
      backupConfig: { with: backupWithEndpoints },
    },
  })
  if (!row) return errorResult(`History entry not found: ${id}`)
  const trackedByHistory =
    typeof row.artifactPath === 'string' && row.artifactPath.startsWith('peer://')
      ? await listPeerRunObjectKeysByHistory([row.id]).catch(
          () => new Map<string, string[]>()
        )
      : new Map<string, string[]>()
  return jsonResult({
    ...row,
    artifactDamage: artifactDamageForRow(row),
    deliveryState: deliveryStateForHistoryRow({
      ...row,
      trackedObjectKeys: trackedByHistory.get(row.id),
    }),
    logOutput: truncateLog(row.logOutput),
    backupConfig: row.backupConfig
      ? redactBackupForMcp(row.backupConfig as unknown as Record<string, unknown>)
      : null,
  })
}

export async function listBackupFilesOp(
  ctx: McpOpsContext,
  historyId: string,
  opts: {
    path?: string
    search?: string
    cursor?: string
    limit?: number
  }
) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'list_backup_files', historyId, async () => {
    const result = await listHistoryFiles(historyId, {
      path: opts.path,
      search: opts.search,
      cursor: opts.cursor,
      limit: opts.limit,
    })
    return jsonResult(result)
  }).catch((error) => errorResult(error instanceof Error ? error.message : 'Failed to list backup files'))
}

export async function restoreHistoryOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean,
  opts: {
    volumeName?: string
    databaseName?: string
    targetPath?: string
    targetServerId?: string
    includePaths?: string[]
    wait?: boolean
  }
) {
  if (!confirm) {
    return errorResult('Refusing to restore: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  const wait = opts.wait !== false
  return audited(ctx.actor, 'restore_history', id, async () => {
    const historyEntry = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, id),
      with: { backupConfig: true },
    })
    if (!historyEntry) throw new Error(`History entry not found: ${id}`)

    // The run's frozen type wins: editing a config from path → database must
    // not route an old artifact into a different restore pipeline.
    const snapshot = parseRestoreSnapshot(historyEntry.configSnapshot)
    const effective = effectiveRestoreConfig(
      snapshot,
      historyEntry.backupConfig ?? { sourcePath: '', destinationPath: '' }
    )
    const sourceType = effective.sourceType
    const allowRetarget = Boolean(
      opts.databaseName || opts.volumeName || opts.targetPath || opts.targetServerId
    )
    const retargeted = restoreRequestIsRetarget(
      {
        targetPath: opts.targetPath,
        targetServerId: opts.targetServerId,
        databaseName: opts.databaseName,
        volumeName: opts.volumeName,
      },
      effective
    )
    // Bearer tokens without remote_exec may only replay the original target.
    assertMcpCanRetargetRestore(ctx, retargeted)
    if (
      sourceType !== 'database' &&
      sourceType !== 'docker_volume' &&
      sourceType !== 'path' &&
      sourceType !== 'git_repo'
    ) {
      throw new Error('Only path, database, docker_volume, and git_repo backups can be restored via MCP')
    }
    let includePaths: string[] | undefined
    if (opts.includePaths !== undefined) {
      if (sourceType !== 'path' && sourceType !== 'docker_volume') {
        throw new Error(
          'Selective restore (includePaths) is only supported for path and Docker volume backups'
        )
      }
      includePaths = normalizeSelectionPaths(opts.includePaths)
    }

    const target = buildRestoreTargetSummary({
      sourceKind: effective.sourceKind,
      sourceType,
      serverId: effective.serverId,
      sourcePath: effective.sourcePath,
      dbName: effective.dbName,
      volumeName: effective.volumeName,
      request: {
        targetPath: opts.targetPath,
        targetServerId: opts.targetServerId,
        databaseName: opts.databaseName,
        volumeName: opts.volumeName,
        includePaths,
      },
      retargeted,
    })

    const releaseRestoreLock = await beginRestore({
      historyId: id,
      configId: historyEntry.configId,
      relatedConfigIds: snapshot?.copyOfConfigId ? [snapshot.copyOfConfigId] : [],
    })
    let job: Awaited<
      ReturnType<
        typeof startRestoreJob<{ body: Record<string, unknown>; log: string }>
      >
    >
    try {
      job = await startRestoreJob(
        {
          historyId: id,
          configId: historyEntry.configId,
          sourceType,
          target,
          triggeredBy: RESTORE_TRIGGER_MCP,
        },
        async ({ signal, onLog, onPhase }): Promise<{ body: Record<string, unknown>; log: string }> => {
          const restoreOptions = {
            confirm: true,
            allowRetarget,
            targetServerId: opts.targetServerId,
            signal,
            onLog,
            onPhase,
            skipRestoreLock: true,
          }
          if (sourceType === 'database') {
            const restored = await restoreDatabaseBackup(id, {
              ...restoreOptions,
              databaseName: opts.databaseName,
            })
            return { body: { database: restored.database }, log: restored.log }
          }
          if (sourceType === 'docker_volume') {
            const restored = await restoreDockerVolumeBackup(id, {
              ...restoreOptions,
              volumeName: opts.volumeName,
              includePaths,
            })
            return { body: { volume: restored.volumeName }, log: restored.log }
          }
          if (sourceType === 'path') {
            const restored = await restorePathBackup(id, {
              ...restoreOptions,
              targetPath: opts.targetPath,
              includePaths,
            })
            return { body: { targetPath: restored.targetPath }, log: restored.log }
          }
          const restored = await restoreGitRepoBackup(id, {
            ...restoreOptions,
            targetPath: opts.targetPath,
          })
          return { body: { targetPath: restored.targetPath }, log: restored.log }
        },
        { onFinally: releaseRestoreLock, rememberPending: !wait }
      )
    } catch (error) {
      releaseRestoreLock()
      throw error
    }

    // No restore_runs row (recording failed): nothing to poll, so wait.
    if (!wait && job.restoreId) {
      return jsonResult({ restoreId: job.restoreId, status: 'running' })
    }

    const result = await job.done
    return jsonResult({
      success: true,
      ...result.body,
      restoreId: job.restoreId,
      log: truncateLog(result.log),
    })
  }).catch((error) => {
    if (error instanceof PeerRecallPendingError) {
      return jsonResult(peerRecallWaitingResponse(error.recallId, error.message))
    }
    return errorResult(error instanceof Error ? error.message : 'Failed to restore')
  })
}

export async function listServersOp(_ctx: McpOpsContext) {
  const all = await db.select().from(servers)
  return jsonResult(all.map((s) => redactServer(s as unknown as Record<string, unknown>)))
}

// Server payload: same shape/limits as the REST API (port bounds, credential rules).
const serverSchema = serverInputSchema

export async function createServerOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_server', undefined, async () => {
    const validated = serverSchema.parse(input)
    if (validated.authType === 'key' && validated.sshKeyId) {
      const key = await db.query.sshKeys.findFirst({
        where: eq(sshKeys.id, validated.sshKeyId),
      })
      if (!key) throw new Error('Selected SSH key not found')
      const storedKeyCheck = await validateSshKeyMaterial(key)
      if (!storedKeyCheck.ok) {
        throw new Error(`Selected SSH key is unusable: ${storedKeyCheck.message}`)
      }
    }
    const credentialCheck = await validateServerCredentials(validated)
    if (!credentialCheck.ok) throw new Error(credentialCheck.message)
    const newServer = {
      id: nanoid(),
      ...validated,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    await db.insert(servers).values(newServer)
    // A stored key referenced by this server is now really used; stop the sweep.
    await claimSshKey(newServer.sshKeyId)
    return jsonResult({
      created: redactServer(newServer as unknown as Record<string, unknown>),
      note: 'Password-only servers cannot execute transfers — attach an SSH key for backups.',
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to create server')
  )
}

export async function updateServerOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_server', id, async () => {
    const validated = serverSchema.parse(input)
    const existing = await db.query.servers.findFirst({ where: eq(servers.id, id) })
    if (!existing) throw new Error(`Server not found: ${id}`)

    // Blank secrets mean "keep the stored value"; explicit null clears.
    const password = validated.password?.trim() ? validated.password : existing.password
    const privateKey = validated.privateKey?.trim()
      ? validated.privateKey
      : existing.privateKey
    const sshKeyId =
      validated.sshKeyId !== undefined
        ? validated.sshKeyId?.trim() || null
        : existing.sshKeyId
    const systemKeyPath =
      validated.systemKeyPath !== undefined
        ? validated.systemKeyPath?.trim() || null
        : existing.systemKeyPath

    if (validated.authType === 'key' && sshKeyId) {
      const key = await db.query.sshKeys.findFirst({ where: eq(sshKeys.id, sshKeyId) })
      if (!key) throw new Error('Selected SSH key not found')
      const storedKeyCheck = await validateSshKeyMaterial(key)
      if (!storedKeyCheck.ok) {
        throw new Error(`Selected SSH key is unusable: ${storedKeyCheck.message}`)
      }
    }

    const credentialCheck = await validateServerCredentials({
      authType: validated.authType,
      password,
      privateKey,
      sshKeyId,
      systemKeyPath,
    })
    if (!credentialCheck.ok) throw new Error(credentialCheck.message)

    await db
      .update(servers)
      .set({ ...validated, password, privateKey, sshKeyId, systemKeyPath, updatedAt: new Date() })
      .where(eq(servers.id, id))
    // A stored key referenced by this server is now really used; stop the sweep.
    await claimSshKey(validated.authType === 'key' ? sshKeyId : null)
    const updated = await db.query.servers.findFirst({ where: eq(servers.id, id) })
    return jsonResult({
      updated: redactServer(updated as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to update server')
  )
}

export async function convertServerToKeyOp(ctx: McpOpsContext, id: string) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'convert_server_to_key', id, async () => {
    const result = await convertServerToKeyAuth(id)
    return jsonResult({
      serverId: result.serverId,
      sshKeyId: result.sshKeyId,
      fingerprint: result.fingerprint,
    })
  }).catch((error) =>
    errorResult(
      error instanceof Error ? error.message : 'Failed to switch server to SSH key auth'
    )
  )
}

export async function deleteServerOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_server', id, async () => {
    const existing = await db.query.servers.findFirst({ where: eq(servers.id, id) })
    if (!existing) throw new Error(`Server not found: ${id}`)

    const referencing = await db.query.backupConfigs.findMany({
      where: or(eq(backupConfigs.serverId, id), eq(backupConfigs.destinationServerId, id)),
      columns: { id: true, name: true },
    })
    if (referencing.length > 0) {
      throw new Error(
        `Server is used by backups: ${referencing.map((b) => b.name).join(', ')}. Delete or reassign those first.`
      )
    }

    await db.delete(servers).where(eq(servers.id, id))
    return jsonResult({ deleted: true, id, name: existing.name })
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to delete server')
  )
}

export async function listS3ProfilesOp(_ctx: McpOpsContext) {
  const profiles = await db.select().from(s3Profiles)
  return jsonResult(profiles.map((p) => redactS3ForMcp(p as unknown as Record<string, unknown>)))
}

export async function getDashboardOp(_ctx: McpOpsContext) {
  const allServers = await db.select({ id: servers.id }).from(servers)
  const allBackups = await db
    .select({ id: backupConfigs.id, enabled: backupConfigs.enabled })
    .from(backupConfigs)
  const allS3 = await db.select({ id: s3Profiles.id }).from(s3Profiles)
  const recent = await db.query.backupHistory.findMany({
    orderBy: [desc(backupHistory.startTime)],
    limit: 5,
    with: { backupConfig: { columns: { id: true, name: true } } },
  })

  return jsonResult({
    servers: allServers.length,
    s3Profiles: allS3.length,
    backups: allBackups.length,
    enabledBackups: allBackups.filter((b) => b.enabled).length,
    recentHistory: recent.map((r) => ({
      id: r.id,
      status: r.status,
      startTime: r.startTime,
      backupName: r.backupConfig?.name,
      errorMessage: r.errorMessage,
    })),
  })
}

/** Probe endpoints without transferring; allowed for read_only tokens. */
export async function validateBackupOp(_ctx: McpOpsContext, id: string) {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: backupWithEndpoints,
  })
  if (!config) return errorResult(`Backup not found: ${id}`)

  const result = await validateBackupConfig(config)
  const validatedAt = new Date()
  await db
    .update(backupConfigs)
    .set({
      lastValidatedAt: validatedAt,
      lastValidationOk: result.ok,
      lastValidationChecks: JSON.stringify(result.checks),
      updatedAt: validatedAt,
    })
    .where(eq(backupConfigs.id, id))

  return jsonResult({
    ...result,
    at: validatedAt.toISOString(),
  })
}

/**
 * Verify a backup's deduplicated chunk store as an async job. Allowed for
 * read_only tokens; deep (`readData`) checks read every pack, so read_only
 * tokens are refused those (they can still run quick checks). Waits by default;
 * `wait=false` returns `{ verifyId, status: 'running' }`.
 */
export async function verifyBackupOp(
  ctx: McpOpsContext,
  id: string,
  readData = false,
  wait = true
) {
  if (readData && ctx.canWrite === false) {
    return errorResult(
      `${READ_ONLY_DENIED} Deep verification reads every pack and can cost egress; use a token without read_only (or a browser session), or run a quick check (readData=false).`
    )
  }
  const config = await loadVerifyConfig(id)
  if (!config) return errorResult(`Backup not found: ${id}`)
  try {
    const job = await startVerifyJob({
      config,
      readData,
      triggeredBy: VERIFY_TRIGGER_MCP,
      manual: true,
    })
    if (!wait) {
      return jsonResult({ verifyId: job.id, status: 'running' })
    }
    const row = await job.done
    return jsonResult(row)
  } catch (error) {
    return errorResult(
      error instanceof Error ? error.message : 'Failed to verify deduplicated storage'
    )
  }
}

/** Get one verification/repair run (full row, live progress while running). */
export async function getVerificationOp(_ctx: McpOpsContext, id: string) {
  const view = await getVerifyRunView(id)
  if (!view) return errorResult(`Verification not found: ${id}`)
  return jsonResult(view)
}

/**
 * Repair the damage found by the latest finished verification. Write tool:
 * requires confirm=true and logs an audit row. Waits by default like
 * verify_backup; `wait=false` returns `{ verifyId, status: 'running' }`.
 */
export async function repairBackupOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean,
  wait = true
) {
  if (!confirm) {
    return errorResult('Refusing to repair: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'repair_backup', id, async () => {
    const config = await loadVerifyConfig(id)
    if (!config) throw new Error(`Backup not found: ${id}`)
    const job = await startRepairJob({
      config,
      triggeredBy: VERIFY_TRIGGER_MCP,
    })
    if (!wait) {
      return jsonResult({ verifyId: job.id, status: 'running' })
    }
    const row = await job.done
    return jsonResult(row)
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to repair storage')
  )
}

/** Run a restore test: load a backup into a disposable target and verify it. */
export async function testRestoreOp(
  ctx: McpOpsContext,
  id: string,
  historyId?: string | null,
  wait = true
) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  const config = await loadVerifyConfig(id)
  if (!config) return errorResult(`Backup not found: ${id}`)
  try {
    const job = await startRestoreTestJob({
      config,
      historyId: historyId ?? null,
      triggeredBy: VERIFY_TRIGGER_MCP,
    })
    if (!wait) {
      return jsonResult({ verifyId: job.id, status: 'running' })
    }
    const row = await job.done
    return jsonResult(row)
  } catch (error) {
    return errorResult(
      error instanceof Error ? error.message : 'Failed to restore-test backup'
    )
  }
}

/** Operator safety posture; allowed for read_only tokens. */
export async function getStatusOp(_ctx: McpOpsContext) {
  const payload = await loadOperatorStatus()
  return jsonResult(payload)
}

/** What the retention policy would delete; allowed for read_only tokens. */
export async function previewRetentionOp(
  _ctx: McpOpsContext,
  id: string,
  overrides: Record<string, unknown> = {}
) {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: {
      destinationServer: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  })
  if (!config) return errorResult(`Backup not found: ${id}`)

  const parsed = retentionPolicySchema.safeParse({
    ...retentionPolicyFromConfig(config),
    ...overrides,
  })
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'policy'}: ${issue.message}`)
      .join('; ')
    return errorResult(`Invalid retention policy: ${issues}`)
  }

  try {
    const preview = await previewRetention({
      ...config,
      ...parsed.data,
      destinationS3ProfileConfig: config.destinationS3Profile
        ? toS3ProfileConfig(config.destinationS3Profile)
        : null,
    })
    return jsonResult(preview)
  } catch (error) {
    return errorResult(
      error instanceof Error ? error.message : 'Failed to preview retention'
    )
  }
}

/**
 * Direct SSH command on a configured server.
 * Requires remote_exec permission (Bearer) or a browser session.
 */
export async function execCommandOp(
  ctx: McpOpsContext,
  serverId: string,
  command: string,
  confirm: boolean,
  timeoutMs?: number
) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  if (!ctx.canRemoteExec) {
    return errorResult(REMOTE_EXEC_DENIED)
  }
  if (!confirm) {
    return errorResult('Refusing to execute: pass confirm=true to proceed')
  }
  return audited(ctx.actor, 'exec_command', serverId, async () => {
    const result = await execRemoteCommand(serverId, command, { timeoutMs })
    return jsonResult(result)
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to execute command')
  )
}
