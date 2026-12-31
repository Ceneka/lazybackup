import { ApiError, readApiError } from "@/lib/api/client-error"
import type { ArtifactDamage } from "@/lib/backup/artifact-damage"
import type { RestoreDatabaseTarget } from "@/lib/backup/database-restore-target"
import {
  canRestoreBackup,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

type HistoryFilter = {
  status?: string
  configId?: string
  search?: string
  day?: string
  /** Inclusive local day key (`YYYY-MM-DD`) for the start of a range. */
  from?: string
  /** Inclusive local day key (`YYYY-MM-DD`) for the end of a range. */
  to?: string
}

type Pagination = {
  limit: number
  offset: number
}

// Type for a backup history entry
export type BackupHistory = {
  id: string
  configId: string
  startTime: string
  endTime?: string | null
  status: "running" | "success" | "failed"
  fileCount?: number | null
  totalSize?: number | null
  transferredSize?: number | null
  errorMessage?: string | null
  logOutput?: string | null
  artifactPath?: string | null
  artifactSha256?: string | null
  /** Raw run snapshot JSON (no secrets); used to detect encrypted dedup runs. */
  configSnapshot?: string | null
  mailboxPending?: boolean
  artifactRemoved?: boolean
  artifactRemovedReason?: string | null
  /** While running, logOutput holds the live buffer and liveLog is true. */
  liveLog?: boolean
  livePhase?: string | null
  /** Server→server only: direct (ephemeral key) or relay (through this host). */
  transferMode?: "direct" | "relay" | null
  transferModeReason?: string | null
  /** Contract C4 — composite delivery state for Bro Space destinations. */
  deliveryState?: "stored" | "waiting" | "failed" | null
  deliveryError?: string | null
  /** Deduplicated Bro Space run: tracked objects delivered out of total. */
  deliveryProgress?: {
    delivered: number
    total: number
  } | null
  /** Scheduled-run retry lifecycle for failed rows. */
  retryState?: "pending" | "scheduled" | "recovered" | "exhausted" | null
  retryAt?: string | null
  recoveredByHistoryId?: string | null
  /** Stored deduplicated data of this run is damaged (set by Verify/Repair). */
  artifactDamage?: ArtifactDamage | null
  /** Successful run whose log holds something to look at. */
  hasWarnings?: boolean | null
  /** Contract C5 — restore defaults captured from the run itself. */
  restoreDefaults?: {
    targetPath: string | null
    targetServerId: string | null
    databaseName: string | null
    volumeName: string | null
    configChangedSinceRun: boolean
    databaseConnection?: {
      engine: string | null
      client: string | null
      container: string | null
      host: string | null
      port: number | null
      user: string | null
      hasSavedPassword?: boolean
    } | null
  } | null
  backupConfig: {
    id: string
    name: string
    sourceKind?: 'local' | 'server' | 's3' | 'git' | null
    sourceType?:
      | 'path'
      | 'docker_volume'
      | 'database'
      | 'lazybackup_instance'
      | 'git_repo'
      | null
    sourcePath?: string | null
    destinationKind?: 'local' | 'server' | 's3' | 'peer' | null
    destinationPath?: string | null
    destinationPeerId?: string | null
    dbEngine?: string | null
    dbClient?: string | null
    dbContainer?: string | null
    dbHost?: string | null
    dbPort?: number | null
    dbUser?: string | null
    hasDbPassword?: boolean
    server?: { id?: string | null; name: string } | null
    destinationServer?: {
      id?: string | null
      name: string
      authType?: string | null
    } | null
    sourceS3Profile?: { name: string } | null
    destinationS3Profile?: { name: string } | null
    sourceGitRepo?: { name: string } | null
    destinationPeer?: {
      id?: string | null
      name: string
      kind?: 'lazybro' | 'lazybackup' | null
      remoteBaseUrl?: string | null
      online?: boolean | null
      lastSeenAt?: string | null
    } | null
  }
}

// Get a paginated list of history entries
export function useHistoryList(
  filters: HistoryFilter = {},
  pagination: Pagination = { limit: 10, offset: 0 }
) {
  return useQuery({
    queryKey: ["history", filters, pagination],
    queryFn: async () => {
      const searchParams = new URLSearchParams()
      if (filters.status) searchParams.set("status", filters.status)
      if (filters.configId) searchParams.set("configId", filters.configId)
      if (filters.search) searchParams.set("search", filters.search)
      if (filters.day) searchParams.set("day", filters.day)
      if (filters.from) searchParams.set("from", filters.from)
      if (filters.to) searchParams.set("to", filters.to)
      searchParams.set("limit", pagination.limit.toString())
      searchParams.set("offset", pagination.offset.toString())

      const res = await fetch(`/api/history?${searchParams.toString()}`)
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      return res.json()
    },
    refetchInterval: (query) => {
      const rows = query.state.data?.history as
        | {
            status?: string
            mailboxPending?: boolean
            deliveryState?: string | null
            retryState?: string | null
          }[]
        | undefined
      // Keep waiting Bro Space rows and retrying failures fresh so they flip
      // to "stored" or "recovered/exhausted" without a manual refresh.
      const active = rows?.some(
        (h) =>
          h.status === "running" ||
          h.mailboxPending === true ||
          h.deliveryState === "waiting" ||
          h.retryState === "pending" ||
          h.retryState === "scheduled"
      )
      return active ? 15_000 : false
    },
  })
}

/**
 * Newest successful run of a backup whose files are still stored. Later runs
 * replace the files of earlier ones when the backup keeps no versions.
 */
export function useLatestAvailableRun(configId: string | null | undefined) {
  const query = useQuery({
    // Under ["history"], so run and delete events refresh it.
    queryKey: ["history", "latestAvailable", configId],
    queryFn: async () => {
      const params = new URLSearchParams({
        configId: configId!,
        status: "success",
        limit: "10",
      })
      const res = await fetch(`/api/history?${params.toString()}`)
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      const data = (await res.json()) as { history?: BackupHistory[] }
      return (
        data.history?.find((run) =>
          canRestoreBackup(restoreEligibilityFromHistory(run))
        ) ?? null
      )
    },
    enabled: Boolean(configId),
  })
  return query.data ?? null
}

// Get a single history entry by ID
export function useHistoryDetail(id: string) {
  return useQuery({
    queryKey: ["history", id],
    queryFn: async () => {
      const res = await fetch(`/api/history/${id}`)
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new ApiError(message, { status: res.status })
      }
      return res.json() as Promise<BackupHistory>
    },
    enabled: !!id,
    // A missing history row is permanent — fail fast instead of retrying the 404.
    retry: (count, err) => (err as { status?: number }).status !== 404 && count < 3,
    // A running job has no SSE update until it finishes; keep the detail fresh
    // so Completed/Duration/log follow the run. Staged Bro Space runs keep
    // polling until the friend ACKs (or the delivery fails).
    refetchInterval: (query) => {
      const entry = query.state.data as
        | {
            status?: string
            endTime?: string | null
            mailboxPending?: boolean
            deliveryState?: string | null
            retryState?: string | null
          }
        | undefined
      if (!entry) return false
      if (
        entry.mailboxPending === true ||
        entry.deliveryState === "waiting" ||
        entry.retryState === "pending" ||
        entry.retryState === "scheduled"
      ) {
        return 15_000
      }
      return entry.status === "running" && !entry.endTime ? 10_000 : false
    },
  })
}

// Get history statistics
export function useHistoryStats() {
  return useQuery({
    queryKey: ["historyStats"],
    queryFn: async () => {
      const res = await fetch("/api/history/stats?chartData=true")
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      return res.json()
    },
    // Refresh data every minute
    refetchInterval: 60000,
  })
}

// Delete a history entry
export function useDeleteHistory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/history/${id}`, {
        method: "DELETE",
      })

      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }

      return id
    },
    onSuccess: (id) => {
      queryClient.invalidateQueries({ queryKey: ["history"] })
      queryClient.invalidateQueries({ queryKey: ["historyStats"] })
      toast.success("History entry deleted successfully")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to delete history entry")
      console.error(error)
    },
  })
}

/** Stop a running backup: aborts its child processes; the run ends failed. */
export function useCancelRun() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/history/${id}/cancel`, { method: "POST" })
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      return id
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["history"] })
      queryClient.invalidateQueries({ queryKey: ["historyStats"] })
      queryClient.invalidateQueries({ queryKey: ["backups"] })
      queryClient.invalidateQueries({ queryKey: ["backup"] })
      queryClient.invalidateQueries({ queryKey: ["dashboard"] })
      toast.success("Cancellation requested")
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : "Failed to cancel the run")
      console.error(error)
    },
  })
}

/** Restore a successful path, Docker volume, or database dump backup */
export function useRestoreBackupHistory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      id,
      volumeName,
      databaseName,
      databaseTarget,
      createDatabase,
      targetPath,
      allowRetarget,
      targetServerId,
      includePaths,
      acceptChangedArtifact,
      retry,
      wait,
    }: {
      id: string
      volumeName?: string
      databaseName?: string
      databaseTarget?: RestoreDatabaseTarget
      createDatabase?: boolean
      targetPath?: string
      allowRetarget?: boolean
      targetServerId?: string | null
      /** Selective restore: relative paths to restore instead of the whole backup. */
      includePaths?: string[]
      /** Use a complete file that differs from the run's record. */
      acceptChangedArtifact?: boolean
      /** Forget a failed friend recall and ask again (server: `retry: true`). */
      retry?: boolean
      /** Await the restore result synchronously (server: `wait: true`). */
      wait?: boolean
    }) => {
      const res = await fetch(`/api/history/${id}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          volumeName,
          databaseName,
          ...(databaseTarget ? { databaseTarget } : {}),
          ...(createDatabase !== undefined ? { createDatabase } : {}),
          targetPath,
          allowRetarget,
          targetServerId,
          ...(includePaths && includePaths.length > 0 ? { includePaths } : {}),
          ...(acceptChangedArtifact ? { acceptChangedArtifact: true } : {}),
          ...(retry ? { retry: true } : {}),
          ...(wait ? { wait: true } : {}),
        }),
      })

      const data = await res.json()
      if (res.status === 202 && data?.status === "waiting") {
        return {
          status: "waiting" as const,
          recallId: String(data.recallId ?? ""),
          message:
            typeof data.message === "string"
              ? data.message
              : "Waiting for your friend’s app — keep it running.",
        }
      }
      if (res.status === 202 && data?.status === "running") {
        return {
          status: "running" as const,
          restoreId:
            typeof data.restoreId === "string" ? data.restoreId : undefined,
        }
      }
      if (!res.ok) {
        throw new Error(data.error || "Failed to restore backup")
      }

      return {
        status: "ok" as const,
        success: true as const,
        volumeName: data.volumeName as string | undefined,
        database: data.database as string | undefined,
        targetPath: data.targetPath as string | undefined,
        restoreId: typeof data.restoreId === "string" ? data.restoreId : undefined,
        log: data.log as string,
      }
    },
    onSuccess: (data) => {
      // A restore (running or finished) leaves a restore_runs row: refresh it.
      void queryClient.invalidateQueries({ queryKey: ["restores"] })
      if (data.status === "waiting" || data.status === "running") return
      if (data.database) {
        toast.success(`Restored database "${data.database}" successfully`)
      } else if (data.targetPath) {
        toast.success(`Restored path "${data.targetPath}" successfully`)
      } else {
        toast.success(`Restored volume "${data.volumeName}" successfully`)
      }
    },
    onError: (error) => {
      // A failed attempt still wrote a `restore_runs` row.
      void queryClient.invalidateQueries({ queryKey: ["restores"] })
      toast.error(error instanceof Error ? error.message : "Failed to restore backup")
      console.error(error)
    },
  })
}
