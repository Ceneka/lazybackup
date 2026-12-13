import type { RestoreTargetSummary } from "@/lib/backup/restore-target-summary"
import { ApiError, readApiError } from "@/lib/api/client-error"
import { useQuery } from "@tanstack/react-query"

export type RestoreRunStatus = "running" | "success" | "failed"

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
    // A running row appears while the synchronous request is in flight.
    refetchInterval: (query) =>
      query.state.data?.restores?.some((run) => run.status === "running")
        ? 5_000
        : false,
  })
}

/** One restore attempt, including its capped log. */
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
