"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export const recoveryKeys = {
  all: ["recovery"] as const,
}

export type RecoveryCandidate = {
  objectKey: string
  sizeBytes: number
  modifiedAt: string | null
}

export type RecoveryFetchJob = {
  id: string
  peerId: string
  objectKey: string
  status: "requesting" | "waiting" | "ready" | "failed"
  recallId: string | null
  error: string | null
  localPath: string | null
  sizeBytes: number | null
  startedAt: string
  updatedAt: string
  friendStatus: string | null
}

export type RecoveryState = {
  fresh: boolean
  hasBackupConfigs: boolean
  peer: { id: string; name: string; online: boolean; lastSeenAt: string | null } | null
  inventory: {
    requestedAt: string | null
    reportedAt: string | null
    pending: boolean
    objectCount: number
  } | null
  candidates: RecoveryCandidate[]
  fetchJob: RecoveryFetchJob | null
  staged: { stagedAt: string; fromPeerId: string; objectKey: string } | null
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => ({}))
  return (body as { error?: string }).error || fallback
}

async function fetchRecoveryState(): Promise<RecoveryState> {
  const response = await fetch("/api/recovery", { cache: "no-store" })
  if (!response.ok) {
    throw new Error(await readError(response, "Couldn’t load recovery status"))
  }
  return response.json()
}

async function postRecovery<T>(body: Record<string, unknown>): Promise<T> {
  const response = await fetch("/api/recovery", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(await readError(response, "Recovery step failed"))
  }
  return response.json()
}

/**
 * Polls faster while a fetch is running or we are waiting for the friend's
 * inventory, so progress shows without a manual refresh.
 */
export function useRecoveryState() {
  return useQuery({
    queryKey: recoveryKeys.all,
    queryFn: fetchRecoveryState,
    refetchInterval: (query) => {
      const data = query.state.data as RecoveryState | undefined
      if (!data) return 5_000
      const fetching =
        data.fetchJob?.status === "requesting" || data.fetchJob?.status === "waiting"
      const waitingForInventory = Boolean(data.peer) && !data.inventory?.reportedAt
      return fetching || waitingForInventory ? 4_000 : false
    },
  })
}

export function useRecoveryActions() {
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: recoveryKeys.all })

  const importKit = useMutation({
    mutationFn: (kit: string) => postRecovery<{ imported: { peerId: string; name: string } }>({ action: "importKit", kit }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t import the kit"),
  })

  const requestInventory = useMutation({
    mutationFn: () => postRecovery<{ requested: boolean }>({ action: "requestInventory" }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t ask your friend"),
  })

  const fetchArchive = useMutation({
    mutationFn: (objectKey: string) => postRecovery<{ job: RecoveryFetchJob }>({ action: "fetch", objectKey }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t start the download"),
  })

  const stage = useMutation({
    mutationFn: (passphrase: string) => postRecovery<{ staged: RecoveryState["staged"] }>({ action: "stage", passphrase }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t open the archive"),
  })

  return { importKit, requestInventory, fetchArchive, stage, refresh }
}
