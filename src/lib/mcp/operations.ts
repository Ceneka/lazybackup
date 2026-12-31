import { detectRunningInContainer } from '@/lib/backup/container-env'
import { getAllowedLocalStorageRoots } from '@/lib/backup/local-paths'
import { restoreRequestIsRetarget } from '@/lib/backup/restore-target'
import {
  validateRestoreDatabaseOptions,
  type RestoreDatabaseTarget,
} from '@/lib/backup/database-restore-target'
import { effectiveRestoreConfig, parseRestoreSnapshot } from '@/lib/backup/restore-snapshot'
import { buildRestoreTargetSummary } from '@/lib/backup/restore-target-summary'
import {
  RESTORE_TRIGGER_MCP,
  startRestoreJob,
} from '@/lib/backup/restore-runs'
import { cancelRestore } from '@/lib/backup/restore-control'
import { beginRestore } from '@/lib/backup/concurrent-run'
import { retentionPolicySchema } from '@/lib/backup/schema'
import {
  READ_ONLY_DENIED,
  REMOTE_EXEC_DENIED,
  assertCanRetargetRestore,
  type ApiTokenPermission,
  type AuthPermissionView,
} from '@/lib/auth/permissions'
import { cancelRun } from '@/lib/backup/run-control'
import { restoreDatabaseBackup, restoreDockerVolumeBackup, restoreGitRepoBackup, restorePathBackup } from '@/lib/backup'
import { listHistoryFiles } from '@/lib/backup/file-browser'
import { restoreDatabaseNameError } from '@/lib/database'
import { normalizeSelectionPaths } from '@/lib/backup/archive-content'
import { writeAuditLog, type AuditActor } from '@/lib/auth/audit'
import { attachLastValidation, validateBackupConfig } from '@/lib/backup/validate'
import { artifactDamageForRow } from '@/lib/backup/artifact-damage'
import { loadHistoryDetail } from '@/lib/backup/history-detail'
import { deleteHistoryEntry } from '@/lib/backup/delete-history'
import { listRestoreRuns, loadRestoreDetail } from '@/lib/backup/restore-query'
import { getHistoryStats } from '@/lib/backup/history-stats'
import { getBackupStorageSummary } from '@/lib/backup/storage-query'
import { getCachedBackupStorageStats } from '@/lib/backup/storage-stats'
import { cancelVerificationById } from '@/lib/backup/verify-cancel'
import { createBackupConfig } from '@/lib/backup/create-config'
import { createBackupConfigsBulk } from '@/lib/backup/bulk-create'
import { updateBackupConfig } from '@/lib/backup/update-config'
import { deleteBackupConfig } from '@/lib/backup/delete-config'
import { backupConfigJsonSchema } from '@/lib/backup/json-schema'
import {
  createS3Profile,
  deleteS3Profile,
  getS3ProfileDetail,
  listS3Profiles,
  testStoredS3Profile,
  updateS3Profile,
} from '@/lib/s3/profile-service'
import {
  createGitRepo,
  deleteGitRepo,
  getGitRepoDetail,
  listGitRepos,
  testGitRepoById,
  updateGitRepo,
} from '@/lib/git/repo-service'
import {
  createServer,
  deleteServer,
  updateServer,
} from '@/lib/ssh/server-service'
import {
  deleteSshKey,
  generateSshKey,
  getSshKeyInstallCommand,
  getSshKeyView,
  listSshKeys,
} from '@/lib/ssh/key-service'
import {
  VERIFY_TRIGGER_MCP,
  loadVerifyConfig,
  startRepairJob,
  startRestoreTestJob,
  startVerifyJob,
  getVerifyRunView,
  getBackupRestoreTestSummary,
  getBackupVerifySummary,
} from '@/lib/backup/verify-runs'
import {
  previewRetention,
  retentionPolicyFromConfig,
} from '@/lib/backup/retention-preview'
import { importStoredRuns, scanStoredRuns } from '@/lib/backup/stored-runs'
import { toS3ProfileConfig } from '@/lib/backup/destination-prep'
import { loadOperatorStatus } from '@/lib/status/load-status'
import { PeerRecallPendingError, peerRecallWaitingResponse } from '@/lib/peer/recall'
import { deliveryStateForHistoryRow } from '@/lib/peer/delivery-state'
import { listPeerRunObjectKeysByHistory } from '@/lib/peer/run-objects'
import { publicPeerColumns } from '@/lib/api/history-query'
import {
  redactBackup,
  redactGitRepo,
  redactS3,
  redactServer,
  redactSettingsForBearer,
} from '@/lib/api/redact'
import { acceptingChangedArtifact } from '@/lib/backup/changed-artifact'
import { CHANGED_ARTIFACT_NEEDS_WHOLE } from '@/lib/backup/history-schema'
import { resumeAutomation } from '@/lib/recovery/pause'
import { SENSITIVE_SETTING_KEYS } from '@/lib/auth/constants'
import { db } from '@/lib/db'
import {
  backupConfigs,
  backupHistory,
  restoreRuns,
  servers,
  settings,
} from '@/lib/db/schema'
import { scheduleBackup, stopBackup } from '@/lib/scheduler'
import { execRemoteCommand } from '@/lib/ssh/exec-remote'
import { convertServerToKeyAuth } from '@/lib/ssh/convert-to-key'
import { and, desc, eq } from 'drizzle-orm'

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
  const dropped = log.length - max
  return `[truncated ${dropped} earlier chars]…\n${log.slice(-max)}`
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

export function mcpAuthView(ctx: McpOpsContext): AuthPermissionView {
  const via = ctx.via
  if (via === 'session' || via === 'unlocked') {
    return { authorized: true, via }
  }
  const permissions: ApiTokenPermission[] = []
  if (ctx.canRemoteExec) permissions.push('remote_exec')
  if (ctx.canWrite === false) permissions.push('read_only')
  return { authorized: true, via: 'bearer', apiToken: { permissions } }
}

/** Issue messages prefixed with their field, so an agent knows what to fix. */
function mcpErrorMessage(error: unknown, fallback: string): string {
  const issues = (error as { issues?: unknown } | null)?.issues
  if (Array.isArray(issues) && issues.length > 0) {
    return (issues as { path?: PropertyKey[]; message?: string }[])
      .map(({ path, message }) =>
        path?.length ? `${path.map(String).join('.')}: ${message}` : message
      )
      .join('; ')
  }
  return error instanceof Error ? error.message : fallback
}

function assertMcpCanRetargetRestore(ctx: McpOpsContext, retargets: boolean) {
  assertCanRetargetRestore(mcpAuthView(ctx), retargets)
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
    const completeConfig = await createBackupConfig(input, mcpAuthView(ctx))
    return jsonResult({
      created: redactBackupForMcp(completeConfig as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to create backup'))
  )
}

export async function createBackupsOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_backups', undefined, async () => {
    const created = await createBackupConfigsBulk(input, mcpAuthView(ctx))
    return jsonResult({
      created: created.map((config) =>
        redactBackupForMcp(config as unknown as Record<string, unknown>)
      ),
      count: created.length,
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to create backups'))
  )
}

export async function updateBackupOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_backup', id, async () => {
    const updated = await updateBackupConfig(id, input, mcpAuthView(ctx))
    return jsonResult({
      updated: redactBackupForMcp(updated as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to update backup'))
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
    const result = await deleteBackupConfig(id)
    return jsonResult({
      deleted: true,
      id: result.id,
      name: result.name,
      copiesDeleted: result.copiesDeleted,
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete backup'))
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
    rows.map(({ versionPath: _versionPath, stoppedContainers: _stoppedContainers, ...row }) => ({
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

export async function getHistoryOp(
  _ctx: McpOpsContext,
  id: string,
  opts: { logOffset?: number; logLimit?: number } = {}
) {
  try {
    const payload = await loadHistoryDetail(id, {
      logOffset: opts.logOffset,
      logLimit: opts.logLimit,
    })
    if (!payload) return errorResult(`History entry not found: ${id}`)
    return jsonResult(payload)
  } catch (error) {
    return errorResult(
      error instanceof Error ? error.message : 'Failed to fetch history entry'
    )
  }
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
    databaseTarget?: RestoreDatabaseTarget
    createDatabase?: boolean
    targetPath?: string
    targetServerId?: string
    includePaths?: string[]
    acceptChangedArtifact?: boolean
    wait?: boolean
  }
) {
  if (!confirm) {
    return errorResult('Refusing to restore: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  if (opts.acceptChangedArtifact && opts.includePaths) {
    return errorResult(CHANGED_ARTIFACT_NEEDS_WHOLE)
  }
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
    const dbTarget = validateRestoreDatabaseOptions({
      sourceType,
      engine: effective.dbEngine ?? historyEntry.backupConfig?.dbEngine,
      target: opts.databaseTarget,
      createDatabase: opts.createDatabase,
      defaults: {
        dbClient: effective.dbClient ?? historyEntry.backupConfig?.dbClient,
        dbContainer: effective.dbContainer ?? historyEntry.backupConfig?.dbContainer,
        dbUser: effective.dbUser ?? historyEntry.backupConfig?.dbUser,
      },
    })
    if (sourceType === 'database' && opts.databaseName) {
      const engine = effective.dbEngine ?? historyEntry.backupConfig?.dbEngine
      if (engine !== 'sqlite') {
        const nameError = restoreDatabaseNameError(opts.databaseName, engine)
        if (nameError) return errorResult(nameError)
      }
    }
    const retargeted = restoreRequestIsRetarget(
      {
        targetPath: opts.targetPath,
        targetServerId: opts.targetServerId,
        databaseName: opts.databaseName,
        databaseTarget: dbTarget,
        volumeName: opts.volumeName,
      },
      effective
    )
    // Bearer tokens without remote_exec may only replay the original target.
    assertMcpCanRetargetRestore(ctx, retargeted)
    // Do not blanket-allow retargeting just because a target field was sent:
    // the pipeline re-checks against the run's real connection (e.g. a linked
    // copy parent) and must refuse a retarget the upper check missed.
    const allowRetarget = retargeted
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
        databaseTarget: dbTarget,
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
        ({ signal, onLog, onPhase }) => acceptingChangedArtifact(opts.acceptChangedArtifact, onLog, async (): Promise<{ body: Record<string, unknown>; log: string }> => {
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
              databaseTarget: dbTarget,
              createDatabase: opts.createDatabase,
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
        }),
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

export async function createServerOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_server', undefined, async () => {
    const newServer = await createServer(input)
    return jsonResult({
      created: redactServer(newServer as unknown as Record<string, unknown>),
      note: 'Password-only servers cannot execute transfers — attach an SSH key for backups.',
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to create server'))
  )
}

export async function updateServerOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_server', id, async () => {
    const updated = await updateServer(id, input)
    return jsonResult({
      updated: redactServer(updated as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to update server'))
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
    const existing = await deleteServer(id)
    return jsonResult({ deleted: true, id, name: existing.name })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete server'))
  )
}

export async function listS3ProfilesOp(_ctx: McpOpsContext) {
  const profiles = await listS3Profiles()
  return jsonResult(profiles.map((p) => redactS3ForMcp(p as unknown as Record<string, unknown>)))
}

export async function getDashboardOp(_ctx: McpOpsContext) {
  const allServers = await db.select({ id: servers.id }).from(servers)
  const allBackups = await db
    .select({ id: backupConfigs.id, enabled: backupConfigs.enabled })
    .from(backupConfigs)
  const allS3 = await listS3Profiles()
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
      server: true,
      sourceS3Profile: true,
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

/** Read-only scan of the destination for backups without a history row. */
export async function scanStoredRunsOp(_ctx: McpOpsContext, id: string) {
  try {
    return jsonResult(await scanStoredRuns(id))
  } catch (error) {
    return errorResult(
      error instanceof Error ? error.message : 'Failed to scan stored backups'
    )
  }
}

/** Import selected backups found in storage as successful history rows. */
export async function importStoredRunsOp(
  ctx: McpOpsContext,
  id: string,
  ids: string[],
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to import backups: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  if (ids.length === 0) return errorResult('Pass at least one candidate id')
  return audited(ctx.actor, 'import_stored_runs', id, async () => {
    const result = await importStoredRuns(id, { confirm: true, ids })
    return jsonResult(result)
  }).catch((error) =>
    errorResult(error instanceof Error ? error.message : 'Failed to import stored backups')
  )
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

// --- Shared-service REST parity tools ---

export async function getS3ProfileOp(_ctx: McpOpsContext, id: string) {
  try {
    const { profile, usedByBackups } = await getS3ProfileDetail(id)
    return jsonResult({
      ...redactS3ForMcp(profile as unknown as Record<string, unknown>),
      usedByBackups,
    })
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch S3 profile'))
  }
}

export async function testS3ProfileOp(ctx: McpOpsContext, id: string) {
  return audited(ctx.actor, 'test_s3_profile', id, async () => {
    return jsonResult(await testStoredS3Profile(id))
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'S3 connection test failed'))
  )
}

export async function createS3ProfileOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_s3_profile', undefined, async () => {
    const created = await createS3Profile(input, mcpAuthView(ctx))
    return jsonResult({
      created: redactS3ForMcp(created as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to create S3 profile'))
  )
}

export async function updateS3ProfileOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_s3_profile', id, async () => {
    const updated = await updateS3Profile(id, input, mcpAuthView(ctx))
    return jsonResult({
      updated: updated
        ? redactS3ForMcp(updated as unknown as Record<string, unknown>)
        : updated,
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to update S3 profile'))
  )
}

export async function deleteS3ProfileOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_s3_profile', id, async () => {
    const profile = await deleteS3Profile(id)
    return jsonResult({ deleted: true, id: profile.id, name: profile.name })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete S3 profile'))
  )
}

export async function listGitReposOp(_ctx: McpOpsContext) {
  try {
    const repos = await listGitRepos()
    return jsonResult(
      repos.map((repo) => redactGitRepo(repo as unknown as Record<string, unknown>))
    )
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch Git repositories'))
  }
}

export async function getGitRepoOp(_ctx: McpOpsContext, id: string) {
  try {
    const { repo, usedByBackups } = await getGitRepoDetail(id)
    return jsonResult({
      ...redactGitRepo(repo as unknown as Record<string, unknown>),
      usedByBackups,
    })
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch Git repository'))
  }
}

export async function testGitRepoOp(ctx: McpOpsContext, id: string) {
  return audited(ctx.actor, 'test_git_repo', id, async () => {
    return jsonResult(await testGitRepoById(id))
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Git connection failed'))
  )
}

export async function createGitRepoOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'create_git_repo', undefined, async () => {
    const created = await createGitRepo(input)
    return jsonResult({
      created: redactGitRepo(created as unknown as Record<string, unknown>),
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to create Git repository'))
  )
}

export async function updateGitRepoOp(ctx: McpOpsContext, id: string, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'update_git_repo', id, async () => {
    const updated = await updateGitRepo(id, input)
    return jsonResult({
      updated: updated
        ? redactGitRepo(updated as unknown as Record<string, unknown>)
        : updated,
    })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to update Git repository'))
  )
}

export async function deleteGitRepoOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_git_repo', id, async () => {
    const repo = await deleteGitRepo(id)
    return jsonResult({ deleted: true, id: repo.id, name: repo.name })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete Git repository'))
  )
}

export async function listSshKeysOp(
  _ctx: McpOpsContext,
  opts?: { includeSystem?: boolean } | boolean
) {
  try {
    const includeSystem =
      typeof opts === 'boolean' ? opts : Boolean(opts?.includeSystem)
    return jsonResult(await listSshKeys(includeSystem))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch SSH keys'))
  }
}

export async function getSshKeyOp(_ctx: McpOpsContext, id: string) {
  try {
    return jsonResult(await getSshKeyView(id))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch SSH key'))
  }
}

export async function getSshKeyInstallCommandOp(ctx: McpOpsContext, id: string) {
  return audited(ctx.actor, 'get_ssh_key_install_command', id, async () => {
    return jsonResult(await getSshKeyInstallCommand(id))
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to build install command'))
  )
}

export async function generateSshKeyOp(ctx: McpOpsContext, input: unknown) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'generate_ssh_key', undefined, async () => {
    return jsonResult(await generateSshKey(input))
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to generate SSH key'))
  )
}

export async function deleteSshKeyOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_ssh_key', id, async () => {
    const key = await deleteSshKey(id)
    return jsonResult({ deleted: true, id: key.id })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete SSH key'))
  )
}

export async function deleteHistoryOp(
  ctx: McpOpsContext,
  id: string,
  confirm: boolean
) {
  if (!confirm) {
    return errorResult('Refusing to delete: pass confirm=true to proceed')
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'delete_history', id, async () => {
    const result = await deleteHistoryEntry(id)
    return jsonResult({ deleted: true, id: result.id, message: result.message })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to delete history entry'))
  )
}

export async function listRestoresOp(
  _ctx: McpOpsContext,
  opts: { configId?: string; historyId?: string; limit?: number } = {}
) {
  try {
    return jsonResult(
      await listRestoreRuns({
        configId: opts.configId,
        historyId: opts.historyId,
        limit: opts.limit,
      })
    )
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch restore runs'))
  }
}

export async function getRestoreOp(
  _ctx: McpOpsContext,
  id: string,
  opts: { logOffset?: number; logLimit?: number } = {}
) {
  try {
    const result = await loadRestoreDetail(id, {
      logOffset: opts.logOffset,
      logLimit: opts.logLimit,
    })
    if (result.kind === 'notFound') return errorResult(`Restore not found: ${id}`)
    return jsonResult(result.payload)
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch restore run'))
  }
}

export async function listVerificationsOp(_ctx: McpOpsContext, id: string) {
  try {
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      columns: { id: true },
    })
    if (!config) return errorResult(`Backup not found: ${id}`)
    return jsonResult(await getBackupVerifySummary(id))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to load verification runs'))
  }
}

export async function listRestoreTestsOp(_ctx: McpOpsContext, id: string) {
  try {
    const config = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, id),
      columns: { id: true },
    })
    if (!config) return errorResult(`Backup not found: ${id}`)
    return jsonResult(await getBackupRestoreTestSummary(id))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to load restore test runs'))
  }
}

export async function cancelVerificationOp(ctx: McpOpsContext, id: string) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'cancel_verification', id, async () => {
    const outcome = await cancelVerificationById(id)
    if (!outcome.ok) throw new Error(outcome.error)
    return jsonResult({ cancelled: true })
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Failed to cancel verification run'))
  )
}

export async function getHistoryStatsOp(
  _ctx: McpOpsContext,
  opts?: { chartData?: boolean } | boolean
) {
  try {
    const chartData = typeof opts === 'boolean' ? opts : Boolean(opts?.chartData)
    return jsonResult(await getHistoryStats({ chartData }))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch backup statistics'))
  }
}

export async function getStorageOp(_ctx: McpOpsContext) {
  try {
    return jsonResult({
      ...(await getCachedBackupStorageStats()),
      allowedLocalRoots: getAllowedLocalStorageRoots(),
      inContainer: await detectRunningInContainer(),
    })
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch storage stats'))
  }
}

export async function getBackupStorageOp(
  _ctx: McpOpsContext,
  id: string,
  opts: { refresh?: boolean } = {}
) {
  try {
    return jsonResult(
      await getBackupStorageSummary(id, { refresh: opts.refresh === true })
    )
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to summarize backup destination'))
  }
}

export async function getNotificationChannelsOp(_ctx: McpOpsContext) {
  const { listNotificationChannels } = await import('@/lib/notify/channels')
  return jsonResult(await listNotificationChannels({ redactWebhookSecrets: true }))
}

export async function getSettingsOp(_ctx: McpOpsContext) {
  try {
    const allSettings = await db.select().from(settings)
    const sensitive = new Set<string>(SENSITIVE_SETTING_KEYS)
    const settingsObject = allSettings.reduce(
      (acc, setting) => {
        if (!sensitive.has(setting.key)) acc[setting.key] = setting.value
        return acc
      },
      {} as Record<string, string | null>
    )
    return jsonResult(redactSettingsForBearer(settingsObject))
  } catch (error) {
    return errorResult(mcpErrorMessage(error, 'Failed to fetch settings'))
  }
}

export async function getBackupSchemaOp(_ctx: McpOpsContext) {
  return jsonResult(backupConfigJsonSchema())
}

export async function resumeSchedulesOp(ctx: McpOpsContext, confirm: boolean) {
  if (!confirm) {
    return errorResult(
      'Refusing to resume: make sure the original instance is off, then pass confirm=true'
    )
  }
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'resume_schedules', undefined, async () =>
    jsonResult({ resumed: await resumeAutomation(), paused: false })
  ).catch((error) => errorResult(mcpErrorMessage(error, 'Failed to resume schedules')))
}

export async function runMaintenanceOp(ctx: McpOpsContext) {
  const denied = denyIfReadOnly(ctx)
  if (denied) return denied
  return audited(ctx.actor, 'run_maintenance', undefined, async () => {
    const { runMaintenancePass } = await import('@/lib/maintenance/history-janitor')
    return jsonResult(await runMaintenancePass())
  }).catch((error) =>
    errorResult(mcpErrorMessage(error, 'Maintenance pass failed'))
  )
}
