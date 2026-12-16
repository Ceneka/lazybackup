import type { RestoreTargetSummary } from "@/lib/backup/restore-target-summary"
import { ApiError, readApiError } from "@/lib/api/client-error"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export type RestoreRunStatus = "running" | "waiting" | "success" | "failed"

export type RestoreRun = {
  id: string
  historyId: string | null
  configId: string
  sourceType: string
  target: RestoreTargetSummary | null
  startTime: string
  endTime: string | null
  status: RestoreRunStatus
  errorMessage: string | null
  /** session | mcp | API token name */
  triggeredBy: string | null
  /** Present on the detail endpoint only. */
  logOutput?: string | null
  /** True while the detail endpoint serves the in-memory live buffer. */
  liveLog?: boolean
  livePhase?: string | null
  /** Pending Bro recall result (status `waiting`, remembered 1 h in memory). */
  recallId?: string
  message?: string
}

export type RestoreListFilters = {
  configId?: string
  historyId?: string
  limit?: number
}

export const restoreKeys = {
  all: ["restores"] as const,
  list: (filters: RestoreListFilters) => ["restores", "list", filters] as const,
  detail: (id: string) => ["restores", id] as const,
}

/**
 * Restore attempts, newest first. The list endpoint omits the log; open
 * `useRestoreRun(id)` for that.
 */
export function useRestoreRuns(
  filters: RestoreListFilters = {},
  options: { enabled?: boolean } = {}
) {
  return useQuery({
    queryKey: restoreKeys.list(filters),
    queryFn: async () => {
      const searchParams = new URLSearchParams()
      if (filters.configId) searchParams.set("configId", filters.configId)
      if (filters.historyId) searchParams.set("historyId", filters.historyId)
      if (filters.limit) searchParams.set("limit", String(filters.limit))
      const res = await fetch(`/api/restores?${searchParams.toString()}`)
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      return res.json() as Promise<{ restores: RestoreRun[]; limit: number }>
    },
    enabled:
      options.enabled !== false &&
      Boolean(filters.configId || filters.historyId),
    refetchInterval: (query) =>
      query.state.data?.restores?.some((run) => run.status === "running")
        ? 5_000
        : false,
  })
}

/** One restore attempt, including its capped log (live while running). */
export function useRestoreRun(id: string | null | undefined) {
  return useQuery({
    queryKey: restoreKeys.detail(id ?? ""),
    queryFn: async () => {
      const res = await fetch(`/api/restores/${id}`)
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new ApiError(message, { status: res.status })
      }
      return res.json() as Promise<RestoreRun>
    },
    enabled: Boolean(id),
    retry: (count, err) => (err as { status?: number }).status !== 404 && count < 2,
    refetchInterval: (query) =>
      query.state.data?.status === "running" ? 3_000 : false,
  })
}

/** Stop a running restore (same in-process control as backup cancel). */
export function useCancelRestore() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/restores/${id}/cancel`, { method: "POST" })
      if (!res.ok) {
        const { message } = await readApiError(res)
        throw new Error(message)
      }
      return id
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: restoreKeys.all })
      toast.success("Cancellation requested")
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Failed to cancel the restore"
      )
    },
  })
}
