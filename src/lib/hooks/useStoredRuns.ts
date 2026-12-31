import { ApiError, readApiError } from "@/lib/api/client-error"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"

export type StoredRunKind = "archive" | "dedup" | "tree"

export type StoredRunItem = {
  id: string
  kind: StoredRunKind
  name: string
  versionName: string | null
  artifactPath: string
  createdAt: string
  fromVersionName: boolean
  complete: boolean
  encrypted: boolean
  fileCount: number | null
  totalSize: number | null
}

export type StoredRunsScan = {
  items: StoredRunItem[]
  warnings: string[]
}

export type ImportStoredRunsResult = {
  imported: Array<{
    id: string
    historyId: string
    artifactPath: string
    createdAt: string
  }>
  skipped: Array<{ id: string; reason: string }>
}

export const storedRunsKeys = {
  scan: (backupId: string) => ["storedRuns", backupId] as const,
}

/** Read-only scan of this backup's destination for runs without a history row. */
export function useStoredRuns(backupId: string, enabled: boolean) {
  return useQuery({
    queryKey: storedRunsKeys.scan(backupId),
    queryFn: async () => {
      const response = await fetch(`/api/backups/${backupId}/stored-runs`)
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to scan storage", {
          status: response.status,
        })
      }
      return (await response.json()) as StoredRunsScan
    },
    enabled: enabled && Boolean(backupId),
    retry: false,
    staleTime: 0,
  })
}

export function useImportStoredRuns(backupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const response = await fetch(
        `/api/backups/${backupId}/stored-runs/import`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirm: true, ids }),
        }
      )
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to import backups", {
          status: response.status,
        })
      }
      return (await response.json()) as ImportStoredRunsResult
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["history"] })
      void queryClient.invalidateQueries({ queryKey: ["historyStats"] })
      void queryClient.invalidateQueries({ queryKey: ["backups"] })
      void queryClient.invalidateQueries({ queryKey: ["backup"] })
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
      void queryClient.invalidateQueries({ queryKey: ["status"] })
      void queryClient.invalidateQueries({ queryKey: ["retentionPreview"] })
      void queryClient.invalidateQueries({
        queryKey: storedRunsKeys.scan(backupId),
      })
    },
  })
}
