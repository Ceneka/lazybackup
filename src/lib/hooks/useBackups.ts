import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import type { RecentRun } from "@/lib/backup/recent-runs"
import type { LatestRunSummary } from "@/lib/backup/run-status"

export type ValidateCheck = {
  id: string
  label: string
  status: "pass" | "fail" | "warn"
  message: string
}

export type LastValidation = {
  ok: boolean
  at: string
  checks: ValidateCheck[]
}

// Type definitions
export interface Backup {
  id: string
  /** Linked copy: parent config id (absent on normal backups). */
  copyOfConfigId?: string | null
  /** List/detail summary of a copy's parent. */
  parentName?: string | null
  parent?: { id: string; name: string } | null
  /** Parent configs: linked copies that run after this one. */
  copies?: BackupCopySummary[]
  sourceKind?: 'local' | 'server' | 's3' | 'git'
  serverId?: string | null
  sourceS3ProfileId?: string | null
  sourceGitRepoId?: string | null
  destinationKind?: 'local' | 'server' | 's3' | 'peer'
  destinationServerId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  name: string
  sourceType?: 'path' | 'docker_volume' | 'database' | 'lazybackup_instance' | 'git_repo'
  sourcePath: string
  destinationPath: string
  schedule: string
  scheduleLabel?: string
  timezone?: string
  nextRun?: string | null
  nextRunFormatted?: string | null
  /** List endpoint only: enabled schedule missed its last expected run (+2h grace). */
  overdue?: boolean
  excludePatterns?: string | null
  includePaths?: string | null
  preBackupCommands?: string | null
  postBackupCommands?: string | null
  onFailureCommands?: string | null
  dbEngine?: 'postgres' | 'mysql' | 'mariadb' | 'sqlite' | null
  dbClient?: 'native' | 'docker' | null
  dbContainer?: string | null
  dbHost?: string | null
  dbPort?: number | null
  dbUser?: string | null
  dbPassword?: string | null
  hasDbPassword?: boolean
  instanceBackupPassphrase?: string | null
  hasInstanceBackupPassphrase?: boolean
  enabled: boolean
  enableEncryption?: boolean
  enableDedup?: boolean
  deleteExtraneous?: boolean
  /** Plain path trees: keep ACLs, xattrs, hard links, sparse files and numeric ids. */
  preserveMetadata?: boolean
  /** Run even when the source is unexpectedly empty. */
  allowEmptySource?: boolean
  /** Containers stopped while a path/docker_volume source is copied. */
  stopContainers?: string[] | null
  /** Docker volumes only: stop every running container that uses the volume. */
  stopVolumeContainers?: boolean
  /** Optional transfer cap in KiB/s; null/undefined = unlimited. */
  bandwidthLimitKbps?: number | null
  /** Optional wall-clock limit in minutes; null/undefined = no limit. */
  runTimeoutMinutes?: number | null
  /** Scheduled restore test interval in days; null/0 = off. */
  restoreTestIntervalDays?: number | null
  /** Optional Docker image for the disposable database restore test. */
  restoreTestImage?: string | null
  successPingUrl?: string | null
  enableVersioning?: boolean
  versionsToKeep?: number
  versionRetentionMode?: 'count' | 'gfs' | null
  gfsKeepDaily?: number | null
  gfsKeepWeekly?: number | null
  gfsKeepMonthly?: number | null
  enableFileRetention?: boolean
  retentionMaxAge?: number
  retentionMaxAgeUnit?: 'days' | 'months'
  retentionMinKeep?: number
  server?: {
    id?: string
    name: string
    host?: string
  } | null
  destinationServer?: {
    id?: string
    name: string
    host?: string
    port?: number
    username?: string
    authType?: 'password' | 'key' | null
  } | null
  sourceS3Profile?: {
    id?: string
    name: string
    bucket?: string
    endpoint?: string
  } | null
  destinationS3Profile?: {
    id?: string
    name: string
    bucket?: string
    endpoint?: string
  } | null
  destinationPeer?: {
    id?: string
    name: string
    quotaBytes?: number
    usedBytes?: number
  } | null
  sourceGitRepo?: {
    id?: string
    name: string
    url?: string
  } | null
  createdAt: string
  updatedAt: string
  lastValidation?: LastValidation | null
  /** Newest history row (status, timing, short error) for list/detail health. */
  latestRun?: LatestRunSummary | null
  /** List only: outcome of the last 30 runs, newest first. */
  recentRuns?: RecentRun[]
}

export interface BackupCopySummary {
  id: string
  name: string
  enabled: boolean
  destinationKind?: 'local' | 'server' | 's3' | 'peer' | null
  destinationServerId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  destinationPath: string
  latestRun?: LatestRunSummary | null
}

export interface BackupDestinationEntry {
  name: string
  type: 'file' | 'directory'
  bytes: number
  size: string
  fileCount: number
  directoryCount: number
  mtime: string
  isVersionDir: boolean
}

export interface BackupDestinationSummary {
  configuredPath: string
  path: string
  exists: boolean
  remote?: boolean
  remoteServerName?: string | null
  source?: 'walk' | 'history'
  estimated?: boolean
  warning?: string
  skippedReason?: string
  totalBytes: number
  totalSize: string
  fileCount: number
  directoryCount: number
  lastModified: string | null
  truncated: boolean
  versioning: {
    enabled: boolean
    versionsToKeep: number | null
    versionCount: number
    versions: BackupDestinationEntry[]
  }
  topLevel: BackupDestinationEntry[]
  dedup?: {
    uniqueBytes: number | null
    logicalBytes: number
    ratio: number | null
    packCount: number | null
  }
}

// Query keys
export const backupKeys = {
  all: ['backups'] as const,
  lists: () => [...backupKeys.all, 'list'] as const,
  list: (filters: string) => [...backupKeys.lists(), { filters }] as const,
  details: () => [...backupKeys.all, 'detail'] as const,
  detail: (id: string) => [...backupKeys.details(), id] as const,
  storage: (id: string) => [...backupKeys.detail(id), 'storage'] as const,
}

// Fetch all backups
export function useBackups() {
  return useQuery({
    queryKey: backupKeys.lists(),
    queryFn: async () => {
      const response = await fetch('/api/backups')
      
      if (!response.ok) {
        throw new Error(`Failed to fetch backups: ${response.status}`)
      }
      
      const data = await response.json()
      
      if (!Array.isArray(data)) {
        throw new Error("Received invalid data format from server")
      }
      
      return data as Backup[]
    }
  })
}

/** Typed 404 so the detail page can render a not-found state without Retry. */
export class BackupNotFoundError extends Error {
  readonly status = 404

  constructor() {
    super("Backup not found")
    this.name = "BackupNotFoundError"
  }
}

// Fetch a single backup
export function useBackup(id: string) {
  return useQuery({
    queryKey: backupKeys.detail(id),
    queryFn: async () => {
      const response = await fetch(`/api/backups/${id}`)
      
      if (!response.ok) {
        if (response.status === 404) {
          throw new BackupNotFoundError()
        }
        throw new Error(`Failed to fetch backup (${response.status})`)
      }
      
      const data = await response.json()
      return data as Backup
    },
    // A missing config will stay missing — don't spend retries on 404.
    retry: (failureCount, error) => {
      if (error instanceof BackupNotFoundError) return false
      return failureCount < 2
    },
    enabled: !!id
  })
}

export type ValidateBackupResult = {
  ok: boolean
  checks: ValidateCheck[]
  at?: string
}

export async function validateBackup(id: string): Promise<ValidateBackupResult> {
  const response = await fetch(`/api/backups/${id}/validate`, { method: "POST" })
  const body = await response.json()
  if (!response.ok) {
    throw new Error(body.error || "Failed to validate backup")
  }
  return body as ValidateBackupResult
}

export type BackupRunOutcome = {
  historyId: string
  status: "success" | "failed"
  errorMessage?: string | null
  /** Bro Space: the artifact is staged here and waiting for the friend's app. */
  mailboxPending?: boolean
  deliveryState?: string | null
  /** The POST hit an already-running run and we followed that one. */
  attached: boolean
}

export type BackupStartOutcome = {
  historyId: string
  attached: boolean
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Maximum time the quick-action poll waits before handing off to History. */
const RUN_POLL_TIMEOUT_MS = 30 * 60 * 1000

/**
 * Start a run without waiting for it. `attached` is true when the server
 * answered 409 and returned the id of a run that was already in progress.
 */
export async function startBackup(id: string): Promise<BackupStartOutcome> {
  const response = await fetch(`/api/backups/${id}/run`, { method: "POST" })
  const body = (await response.json().catch(() => ({}))) as {
    error?: string
    historyId?: string
  }
  const historyId = typeof body.historyId === "string" ? body.historyId : undefined

  if (!historyId) {
    throw new Error(
      body.error ||
        (response.ok
          ? "Backup started but no history id was returned"
          : "Failed to start backup")
    )
  }

  if (!response.ok && response.status !== 409) {
    throw new Error(body.error || "Failed to start backup")
  }

  return { historyId, attached: response.status === 409 }
}

/** Start a backup and wait until the history row is success or failed. */
export async function runBackupUntilDone(id: string): Promise<BackupRunOutcome> {
  const started = await startBackup(id)
  const historyId = started.historyId

  const deadline = Date.now() + RUN_POLL_TIMEOUT_MS
  let delayMs = 700
  let consecutiveErrors = 0

  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(
        "Backup is still running — follow it from History instead of waiting here"
      )
    }

    const histRes = await fetch(`/api/history/${historyId}`)
    if (!histRes.ok) {
      consecutiveErrors += 1
      if (consecutiveErrors > 8) {
        throw new Error("Lost track of backup run status")
      }
      await sleep(delayMs)
      delayMs = Math.min(4000, Math.round(delayMs * 1.35))
      continue
    }
    consecutiveErrors = 0
    const entry = (await histRes.json()) as {
      status?: string
      errorMessage?: string | null
      mailboxPending?: boolean
      deliveryState?: string | null
    }
    if (entry.status === "success" || entry.status === "failed") {
      return {
        historyId,
        status: entry.status,
        errorMessage: entry.errorMessage ?? null,
        mailboxPending: Boolean(entry.mailboxPending),
        deliveryState: entry.deliveryState ?? null,
        attached: started.attached,
      }
    }
    await sleep(delayMs)
    delayMs = Math.min(4000, Math.round(delayMs * 1.35))
  }
}

// Summarize on-disk files at the backup destination
export function useBackupStorage(id: string) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: backupKeys.storage(id),
    queryFn: async () => {
      const response = await fetch(`/api/backups/${id}/storage`)

      if (!response.ok) {
        if (response.status === 404) {
          throw new Error("Backup not found")
        }
        throw new Error("Failed to fetch backup storage summary")
      }

      return response.json() as Promise<BackupDestinationSummary>
    },
    enabled: !!id,
  })
  /** Re-measure on the server (`?refresh=1`; honoured when the cache is ≥60 s old). */
  const refresh = async () => {
    const response = await fetch(`/api/backups/${id}/storage?refresh=1`)
    if (!response.ok) throw new Error("Failed to refresh backup storage summary")
    const summary = (await response.json()) as BackupDestinationSummary
    queryClient.setQueryData(backupKeys.storage(id), summary)
    return summary
  }
  return Object.assign(query, { refresh })
}

// Pause / resume a backup without opening the edit form
// (`POST /api/backups/:id/toggle` only flips `enabled`; validation stays).
export function useToggleBackup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/backups/${id}/toggle`, {
        method: "POST",
      })

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string
        } | null
        throw new Error(body?.error || "Failed to toggle backup")
      }

      const updated = (await response.json()) as {
        id?: string
        enabled?: boolean
      }
      return {
        id: typeof updated.id === "string" ? updated.id : id,
        enabled: Boolean(updated.enabled),
      }
    },
    onMutate: async (id) => {
      const lists = queryClient.getQueryData<Backup[]>(backupKeys.lists())

      // Optimistically flip the list badges. The detail view is left alone so
      // its Pause/Resume button keeps describing the in-flight action.
      if (lists) {
        queryClient.setQueryData<Backup[]>(
          backupKeys.lists(),
          lists.map((backup) =>
            backup.id === id ? { ...backup, enabled: !backup.enabled } : backup
          )
        )
      }

      return { lists }
    },
    onError: (error, _id, context) => {
      if (context?.lists) {
        queryClient.setQueryData(backupKeys.lists(), context.lists)
      }
      toast.error(error instanceof Error ? error.message : "Failed to toggle backup")
    },
    onSuccess: (result) => {
      toast.success(result.enabled ? "Backup resumed" : "Backup paused")
    },
    onSettled: (_result, _error, id) => {
      void queryClient.invalidateQueries({ queryKey: backupKeys.detail(id), exact: true })
      void queryClient.invalidateQueries({ queryKey: backupKeys.lists() })
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
    },
  })
}

// Delete a backup
export function useDeleteBackup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/backups/${id}`, {
        method: "DELETE",
      })

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: string
        } | null
        throw new Error(body?.error || "Failed to delete backup")
      }

      return id
    },
    onSuccess: (id) => {
      queryClient.invalidateQueries({ queryKey: backupKeys.lists() })
      // exact: keep the destination storage summary (recursive walk) untouched.
      queryClient.invalidateQueries({ queryKey: backupKeys.detail(id), exact: true })
      toast.success("Backup deleted successfully")
    },
    onError: (error) => {
      console.error("Error deleting backup:", error)
      toast.error(error instanceof Error ? error.message : "Failed to delete backup")
    }
  })
}
