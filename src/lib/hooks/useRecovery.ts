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

export type RecoveryArchiveSource = "friend" | "s3" | "ssh" | "upload"

export type RecoveryFetchJob = {
  id: string
  source: RecoveryArchiveSource
  peerId: string | null
  objectKey: string
  status: "requesting" | "waiting" | "downloading" | "ready" | "failed"
  recallId: string | null
  error: string | null
  localPath: string | null
  sizeBytes: number | null
  totalBytes: number | null
  bytesDownloaded: number
  encrypted: boolean
  startedAt: string
  updatedAt: string
  friendStatus: string | null
}

export type RecoveryStagedMarker = {
  stagedAt: string
  fromPeerId: string
  objectKey: string
  source?: "peer" | "upload" | "s3" | "ssh"
}

export type RecoveryS3Connection = {
  endpoint: string
  region?: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  prefix?: string
  allowPrivateEndpoint?: boolean
}

export type RecoverySshConnection = {
  host: string
  port: number
  username: string
  authType: "password" | "key"
  password?: string
  privateKey?: string
  path: string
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
  staged: RecoveryStagedMarker | null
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
 * Streams a chosen file to the recovery temp area with upload progress. Uses
 * XMLHttpRequest because fetch has no upload progress events.
 */
export function uploadRecoveryArchive(
  file: File,
  options: { onProgress?: (loaded: number, total: number) => void; signal?: AbortSignal } = {}
): Promise<{ job: RecoveryFetchJob }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open("POST", `/api/recovery/upload?name=${encodeURIComponent(file.name)}`)
    xhr.setRequestHeader("Content-Type", "application/octet-stream")
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) options.onProgress?.(event.loaded, event.total)
    }
    xhr.onload = () => {
      let body: unknown = {}
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : {}
      } catch {
        // handled below
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as { job: RecoveryFetchJob })
      } else {
        reject(
          new Error(
            (body as { error?: string }).error || "Couldn’t upload the archive. Try again."
          )
        )
      }
    }
    xhr.onerror = () => reject(new Error("Couldn’t upload the archive. Check the connection and try again."))
    xhr.onabort = () => reject(new Error("Upload cancelled."))
    if (options.signal) {
      if (options.signal.aborted) {
        xhr.abort()
        return
      }
      options.signal.addEventListener("abort", () => xhr.abort(), { once: true })
    }
    xhr.send(file)
  })
}

/**
 * Polls faster while a transfer is running or we are waiting for the friend's
 * inventory, so progress shows without a manual refresh.
 */
export function useRecoveryState() {
  return useQuery({
    queryKey: recoveryKeys.all,
    queryFn: fetchRecoveryState,
    refetchInterval: (query) => {
      const data = query.state.data as RecoveryState | undefined
      if (!data) return 5_000
      const job = data.fetchJob
      if (job?.status === "downloading") return 700
      const transferring = job?.status === "requesting" || job?.status === "waiting"
      const waitingForInventory = Boolean(data.peer) && !data.inventory?.reportedAt
      return transferring || waitingForInventory ? 4_000 : false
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

  const listS3 = useMutation({
    mutationFn: (connection: RecoveryS3Connection) =>
      postRecovery<{ candidates: RecoveryCandidate[] }>({ action: "listS3", connection }),
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t list the S3 storage"),
  })

  const listSsh = useMutation({
    mutationFn: (connection: RecoverySshConnection) =>
      postRecovery<{ candidates: RecoveryCandidate[] }>({ action: "listSsh", connection }),
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t list the server files"),
  })

  const downloadS3 = useMutation({
    mutationFn: (args: { connection: RecoveryS3Connection; objectKey: string; sizeBytes?: number }) =>
      postRecovery<{ job: RecoveryFetchJob }>({
        action: "downloadS3",
        connection: args.connection,
        objectKey: args.objectKey,
        sizeBytes: args.sizeBytes,
      }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t start the download"),
  })

  const downloadSsh = useMutation({
    mutationFn: (args: { connection: RecoverySshConnection; objectKey: string; sizeBytes?: number }) =>
      postRecovery<{ job: RecoveryFetchJob }>({
        action: "downloadSsh",
        connection: args.connection,
        objectKey: args.objectKey,
        sizeBytes: args.sizeBytes,
      }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t start the download"),
  })

  const cancel = useMutation({
    mutationFn: () => postRecovery<{ cancelled: boolean }>({ action: "cancel" }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t cancel"),
  })

  const discard = useMutation({
    mutationFn: () => postRecovery<{ discarded: boolean }>({ action: "discard" }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t discard the archive"),
  })

  const stage = useMutation({
    mutationFn: (passphrase: string | undefined) =>
      postRecovery<{ staged: RecoveryStagedMarker }>({ action: "stage", passphrase }),
    onSuccess: refresh,
    onError: (error) => toast.error(error instanceof Error ? error.message : "Couldn’t open the archive"),
  })

  return {
    importKit,
    requestInventory,
    fetchArchive,
    listS3,
    listSsh,
    downloadS3,
    downloadSsh,
    cancel,
    discard,
    stage,
    refresh,
  }
}
