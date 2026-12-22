import { ApiError, readApiError } from "@/lib/api/client-error"
import type {
  BackupRestoreTestSummary,
  BackupVerifySummary,
  VerifyRunDetail,
} from "@/lib/dedup-verify-view"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { QueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"

export const dedupVerifyKeys = {
  all: ["dedupVerify"] as const,
  summary: (backupId: string) =>
    ["dedupVerify", "backup", backupId] as const,
  restoreTestSummary: (backupId: string) =>
    ["dedupVerify", "restoreTest", "backup", backupId] as const,
  run: (verifyId: string) => ["dedupVerify", "run", verifyId] as const,
}

async function readJsonOrThrow<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    const { message } = await readApiError(response)
    throw new ApiError(message || fallback, { status: response.status })
  }
  return (await response.json()) as T
}

/** Invalidate everything a finished check/repair can change. */
export function invalidateAfterVerifyJob(
  queryClient: QueryClient,
  backupId: string
): void {
  void queryClient.invalidateQueries({
    queryKey: dedupVerifyKeys.summary(backupId),
  })
  void queryClient.invalidateQueries({
    queryKey: dedupVerifyKeys.restoreTestSummary(backupId),
  })
  void queryClient.invalidateQueries({ queryKey: ["history"] })
  void queryClient.invalidateQueries({ queryKey: ["status"] })
  void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
}

/**
 * Latest verification/repair runs of a backup, the active one (if any) and
 * last successful quick/deep timestamps.
 */
export function useBackupVerifySummary(
  backupId: string,
  options: { enabled?: boolean } = {}
) {
  return useQuery({
    queryKey: dedupVerifyKeys.summary(backupId),
    queryFn: async () =>
      readJsonOrThrow<BackupVerifySummary>(
        await fetch(`/api/backups/${backupId}/verify`),
        "Failed to load verification runs"
      ),
    enabled: Boolean(backupId) && options.enabled !== false,
    refetchInterval: (query) => {
      const running = query.state.data?.running
      if (!running) return false
      return running.status === "waiting" ? 15_000 : 2_000
    },
  })
}

/**
 * Latest restore-test runs of a backup, the active one (if any), and last
 * successful/finished timestamps.
 */
export function useBackupRestoreTestSummary(
  backupId: string,
  options: { enabled?: boolean } = {}
) {
  return useQuery({
    queryKey: dedupVerifyKeys.restoreTestSummary(backupId),
    queryFn: async () =>
      readJsonOrThrow<BackupRestoreTestSummary>(
        await fetch(`/api/backups/${backupId}/restore-test`),
        "Failed to load restore test runs"
      ),
    enabled: Boolean(backupId) && options.enabled !== false,
    refetchInterval: (query) => {
      const running = query.state.data?.running
      return running ? 2_000 : false
    },
  })
}

/** Start a restore test of the latest successful run (or a given history row). */
export function useStartRestoreTest(backupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (options: { historyId?: string } = {}) => {
      const response = await fetch(`/api/backups/${backupId}/restore-test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ historyId: options.historyId }),
      })
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to start restore test", {
          status: response.status,
        })
      }
      const body = (await response.json().catch(() => null)) as {
        verifyId?: unknown
      } | null
      if (!body || typeof body.verifyId !== "string" || !body.verifyId) {
        throw new Error("The server did not return a restore test id")
      }
      return body.verifyId
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: dedupVerifyKeys.restoreTestSummary(backupId),
      })
    },
  })
}

/**
 * One verification/repair run with its log and live progress. Polls every
 * 2 s while running (15 s while waiting for a friend's app).
 */
export function useVerifyRun(verifyId: string | null | undefined) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: dedupVerifyKeys.run(verifyId ?? ""),
    queryFn: async () =>
      readJsonOrThrow<VerifyRunDetail>(
        await fetch(`/api/verifications/${verifyId}`),
        "Failed to load verification run"
      ),
    enabled: Boolean(verifyId),
    retry: (count, error) =>
      (error as { status?: number }).status !== 404 && count < 2,
    refetchInterval: (current) => {
      const status = current.state.data?.status
      if (status === "running") return 2_000
      if (status === "waiting") return 15_000
      return false
    },
  })

  const status = query.data?.status
  const runId = query.data?.id
  const configId = query.data?.configId
  const invalidatedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!runId || !configId || !status) return
    if (status !== "ok" && status !== "problems" && status !== "failed") return
    const marker = `${runId}:${status}`
    if (invalidatedFor.current === marker) return
    invalidatedFor.current = marker
    invalidateAfterVerifyJob(queryClient, configId)
  }, [runId, configId, status, queryClient])

  return query
}

/** Start a quick (metadata) or deep (reads every pack) verification job. */
export function useStartDedupVerify(backupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (options: { readData?: boolean } = {}) => {
      const response = await fetch(`/api/backups/${backupId}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ readData: options.readData === true }),
      })
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to start verification", {
          status: response.status,
        })
      }
      const body = (await response.json().catch(() => null)) as {
        verifyId?: unknown
      } | null
      if (!body || typeof body.verifyId !== "string" || !body.verifyId) {
        throw new Error("The server did not return a verification id")
      }
      return body.verifyId
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: dedupVerifyKeys.summary(backupId),
      })
    },
  })
}

/** Repair the damage found by the latest finished check (confirmed). */
export function useRepairDedupVerify(backupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const response = await fetch(`/api/backups/${backupId}/repair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      })
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to start repair", {
          status: response.status,
        })
      }
      const body = (await response.json().catch(() => null)) as {
        verifyId?: unknown
      } | null
      if (!body || typeof body.verifyId !== "string" || !body.verifyId) {
        throw new Error("The server did not return a repair id")
      }
      return body.verifyId
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: dedupVerifyKeys.summary(backupId),
      })
    },
  })
}

/** Cancel a running verification/repair job. */
export function useCancelDedupVerify(backupId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (verifyId: string) => {
      const response = await fetch(`/api/verifications/${verifyId}/cancel`, {
        method: "POST",
      })
      if (!response.ok) {
        const { message } = await readApiError(response)
        throw new ApiError(message || "Failed to cancel verification", {
          status: response.status,
        })
      }
      return verifyId
    },
    onSuccess: (verifyId) => {
      void queryClient.invalidateQueries({
        queryKey: dedupVerifyKeys.run(verifyId),
      })
      void queryClient.invalidateQueries({
        queryKey: dedupVerifyKeys.summary(backupId),
      })
    },
  })
}
