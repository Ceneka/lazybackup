import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export type PeerSummary = {
  id: string
  name: string
  remoteBaseUrl: string
  remotePeerId: string | null
  quotaBytes: number
  quotaGb: number
  usedBytes: number
  transport: "mailbox" | "direct"
  status: string
  inboundTokenPrefix: string
  lastSeenAt: string | null
  lastActivityAt: string | null
  pendingSyncCount?: number
  createdAt: string
  updatedAt: string
  // Contract C1 (owner: delivery/reporting task) — all optional so this UI
  // renders gracefully before the backend lands.
  kind?: "lazybro" | "lazybackup"
  online?: boolean
  pendingBytes?: number
  oldestPendingAt?: string | null
  /** Bytes OUR backups use on THEIR disk, as reported by them. */
  remoteUsedBytes?: number | null
  remoteQuotaBytes?: number | null
  remoteLastError?: string | null
  remoteLastSyncAt?: string | null
  remoteAppVersion?: string | null
  remoteReportedAt?: string | null
  /** Friend's app told us it disconnected (ISO). */
  remoteDisconnectedAt?: string | null
  /** Removed friends only: their stored copies are deleted after this (ISO). */
  purgeAfter?: string | null
  /** Bytes this friend may store here: agreed quota, lowered by the owner cap. */
  storeLimitBytes?: number
  /** Owner cap in bytes; null/absent = the agreed quota applies. */
  storeLimitCustomBytes?: number | null
  /** Owner switch: false pauses this friend's uploads here. */
  acceptBackups?: boolean
  /** What a LazyBro friend stores on this host (from the peer's v1/ namespace). */
  storedBy?: PeerStoredBy
}

export type PeerStoredBy = {
  folders: number
  versions: number
  bytes: number
  lastUploadAt: string | null
}

export type PeerInviteSummary = {
  id: string
  code: string
  label: string
  quotaBytes: number
  quotaGb: number
  status: string
  expiresAt: string
  createdAt: string
  localBaseUrl: string
  /** Present once the invite has been consumed. */
  peerId?: string | null
}

export type PeersResponse = {
  instanceBaseUrl: string | null
  peers: PeerSummary[]
  /** Removed friends whose stored copies are kept until `purgeAfter`. */
  removedPeers?: PeerSummary[]
  invites: PeerInviteSummary[]
}

export type SyncNowResult = {
  ok: boolean
  note?: string
}

export type RemovePeerResult = {
  removed?: boolean
  disabledBackups?: number
  freedBytes?: number
  keptBytes?: number
  keptUntil?: string | null
}

export const peerKeys = {
  all: ["peers"] as const,
}

export type SuggestedQuotaResponse = {
  suggestedGb: number
  basisBytes: number
  configsCounted: number
}

/** Quota hint for the invite wizard, derived from our current backups. */
export function useSuggestedQuota() {
  return useQuery({
    queryKey: [...peerKeys.all, "suggested-quota"] as const,
    queryFn: async (): Promise<SuggestedQuotaResponse> => {
      const res = await fetch("/api/peers/suggested-quota")
      if (!res.ok) throw new Error("Failed to load suggested quota")
      return res.json()
    },
    staleTime: 60_000,
  })
}

/** Keep raw transport text out of toasts. */
export function friendlyPeerError(message: string, fallback: string): string {
  const text = (message || "").trim()
  if (!text) return fallback
  if (/fetch failed|failed to fetch|networkerror/i.test(text)) {
    return "Couldn’t reach that address. Check it and try again."
  }
  if (/must use https|use https:\/\//i.test(text)) {
    return "Public addresses must use https://. Pick an HTTPS address, Tailscale, or an allowed home-network address."
  }
  if (/targets a disallowed address|private/i.test(text)) {
    return "That address can’t be used for invites. Pick a public, Tailscale, or allowed home-network address."
  }
  return text
}

/** Invite-specific mapping: never show a parser error or a bare "Validation error". */
function friendlyAcceptError(message: string): string {
  const text = (message || "").trim()
  if (/validation error/i.test(text)) {
    return "That invite is incomplete. Paste the whole code."
  }
  if (/json|unexpected token|not valid json/i.test(text)) {
    return "That invite doesn’t look right. Copy the whole message from your friend — it starts with lb1."
  }
  return text
}

async function fetchPeers(): Promise<PeersResponse> {
  const res = await fetch("/api/peers")
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(
      friendlyPeerError(
        (err as { error?: string }).error || "",
        "Failed to load Bro Space"
      )
    )
  }
  return res.json()
}

function hasPendingInvite(data: PeersResponse | undefined): boolean {
  if (!data?.invites?.length) return false
  return data.invites.some(
    (invite) =>
      invite.status === "pending" &&
      new Date(invite.expiresAt).getTime() > Date.now()
  )
}

/**
 * Bro Space peers/invites.
 *
 * Polls every 3 s while the invite wizard is open or an invite is pending
 * (so pairing shows up without a reload) and every 15 s otherwise.
 */
export function usePeers(options?: { wizardOpen?: boolean }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: peerKeys.all,
    queryFn: fetchPeers,
    refetchOnWindowFocus: true,
    refetchInterval: (q) => {
      const data = q.state.data as PeersResponse | undefined
      return options?.wizardOpen || hasPendingInvite(data) ? 3_000 : 15_000
    },
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey: peerKeys.all })

  const post = async (body: Record<string, unknown>) => {
    const res = await fetch("/api/peers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(
        friendlyPeerError(
          (err as { error?: string }).error || "",
          "Request failed"
        )
      )
    }
    return res.json()
  }

  const setBaseUrl = useMutation({
    mutationFn: (baseUrl: string) => post({ action: "setBaseUrl", baseUrl }),
    onSuccess: () => {
      invalidate()
      toast.success("Address saved")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const createInvite = useMutation({
    mutationFn: (input: { label: string; quotaGb: number }) =>
      post({ action: "createInvite", ...input }) as Promise<{
        inviteCode: string
        expiresAt: string
        quotaGb: number
      }>,
    onSuccess: () => invalidate(),
    onError: (e: Error) => toast.error(e.message),
  })

  const acceptInvite = useMutation({
    mutationFn: (input: { inviteCode: string; label: string }) =>
      post({ action: "acceptInvite", ...input }),
    onSuccess: () => {
      invalidate()
      toast.success("Paired with your friend")
    },
    onError: (e: Error) => toast.error(friendlyAcceptError(e.message)),
  })

  const cancelInvite = useMutation({
    mutationFn: (inviteId: string) => post({ action: "cancelInvite", inviteId }),
    onSuccess: () => {
      invalidate()
      toast.success("Invite cancelled")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  const revokePeer = useMutation({
    mutationFn: (peerId: string) => post({ action: "revokePeer", peerId }),
    onSuccess: () => {
      invalidate()
      toast.success("Access revoked")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  // Contract C2 (owner: peer-lifecycle task).
  const renamePeer = useMutation({
    mutationFn: (input: { peerId: string; name: string }) =>
      post({ action: "renamePeer", ...input }),
    onSuccess: () => {
      invalidate()
      toast.success("Name updated")
    },
    onError: (e: Error) =>
      toast.error(
        /validation error/i.test(e.message)
          ? "Renaming isn’t available on this version."
          : e.message
      ),
  })

  const removePeer = useMutation({
    mutationFn: (input: { peerId: string; deleteNow?: boolean }) =>
      post({ action: "removePeer", ...input }) as Promise<RemovePeerResult>,
    onSuccess: (result) => {
      invalidate()
      const disabled = result?.disabledBackups ?? 0
      const kept = (result?.keptBytes ?? 0) > 0
      const base =
        disabled > 0
          ? `Friend removed. ${disabled} backup${disabled === 1 ? "" : "s"} turned off.`
          : "Friend removed"
      toast.success(
        kept ? `${base} Their copies are kept for 7 days.` : base
      )
    },
    onError: (e: Error) =>
      toast.error(
        /validation error/i.test(e.message)
          ? "Couldn’t remove this friend on this version. Use Revoke access instead."
          : e.message
      ),
  })

  const purgePeer = useMutation({
    mutationFn: (peerId: string) => post({ action: "purgePeer", peerId }),
    onSuccess: () => {
      invalidate()
      toast.success("Their copies were deleted")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  /** Owner cap on what a LazyBro friend stores here; null = the agreed quota. */
  const setStoreLimit = useMutation({
    mutationFn: (input: { peerId: string; storeLimitGb: number | null }) =>
      post({ action: "setStoreLimit", ...input }),
    onSuccess: (_data, input) => {
      invalidate()
      toast.success(
        input.storeLimitGb == null
          ? "Limit reset to the agreed space"
          : `Limit set to ${input.storeLimitGb} GB`
      )
    },
    onError: (e: Error) => toast.error(e.message),
  })

  /** Pause or resume accepting a LazyBro friend's backups here. */
  const setAcceptBackups = useMutation({
    mutationFn: (input: { peerId: string; enabled: boolean }) =>
      post({ action: "setAcceptBackups", ...input }),
    onSuccess: (_data, input) => {
      invalidate()
      toast.success(
        input.enabled ? "Accepting their backups again" : "Paused their backups here"
      )
    },
    onError: (e: Error) => toast.error(e.message),
  })

  /** Delete everything the friend stored here (their folders and versions). */
  const purgeStoredBackups = useMutation({
    mutationFn: (peerId: string) => post({ action: "purgeStoredBackups", peerId }),
    onSuccess: () => {
      invalidate()
      toast.success("Their backups here were deleted")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  /** Clears the peer's sync backoff and runs one pass now (full-LB peers only do work). */
  const syncNow = useMutation({
    mutationFn: (peerId: string) =>
      post({ action: "syncNow", peerId }) as Promise<SyncNowResult>,
    onSuccess: (result) => {
      invalidate()
      if (result?.ok) toast.success(result.note ?? "Synced")
      else toast.error(result?.note ?? "Couldn’t reach your friend just now.")
    },
    onError: (e: Error) => toast.error(e.message),
  })

  return {
    ...query,
    syncNow,
    setBaseUrl,
    createInvite,
    acceptInvite,
    cancelInvite,
    revokePeer,
    renamePeer,
    removePeer,
    purgePeer,
    setStoreLimit,
    setAcceptBackups,
    purgeStoredBackups,
  }
}

export type RecoveryKitPayload = {
  v: 1
  peerId: string
  name: string
  token: string
  quotaBytes: number
  transport: "mailbox" | "direct"
  remotePeerId: string | null
  remoteBaseUrl: string
  createdAt: string
}

export type RecoveryKitResponse =
  | { status: "ready"; kit: RecoveryKitPayload }
  | { status: "rotating" }

export type RecoveryKitInput = {
  peerId: string
  /** Fresh step-up proof when the instance is locked. */
  currentPassword?: string
  stepUpToken?: string
}

/**
 * Make a recovery kit for a friend (session only; the server refuses Bearer
 * tokens). `rotating` means a legacy pair is waiting for the friend's agent to
 * pick up a new token; ask again later.
 */
export function useRecoveryKit() {
  return useMutation({
    mutationFn: async (input: RecoveryKitInput): Promise<RecoveryKitResponse> => {
      const res = await fetch("/api/peers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "recoveryKit", ...input }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(
          friendlyPeerError(
            (err as { error?: string }).error || "",
            "Couldn’t make a recovery kit"
          )
        )
      }
      return res.json()
    },
  })
}

export type PeerInventoryObject = { key: string; size: number; mtime: number }

export type PeerInventoryResponse = {
  requestedAt: number | null
  reportedAt: number | null
  /** Asked for, and the friend has not reported since. */
  pending: boolean
  objects: PeerInventoryObject[]
}

/**
 * What a friend reported holding for us. Polls every 3 s while a request is
 * pending (the friend answers on its next work poll).
 */
export function usePeerInventory(peerId: string | null | undefined, enabled = true) {
  return useQuery({
    queryKey: [...peerKeys.all, "inventory", peerId] as const,
    enabled: !!peerId && enabled,
    queryFn: async (): Promise<PeerInventoryResponse> => {
      const res = await fetch(
        `/api/peers/inventory?peerId=${encodeURIComponent(peerId ?? "")}`
      )
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(
          (err as { error?: string }).error || "Couldn’t load the friend’s inventory"
        )
      }
      return res.json()
    },
    refetchInterval: (query) => (query.state.data?.pending ? 3000 : false),
  })
}

/** Ask a friend to report what it holds for us (direct peers answer immediately). */
export function useRequestPeerInventory() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (peerId: string) => {
      const res = await fetch("/api/peers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "requestInventory", peerId }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(
          (err as { error?: string }).error || "Couldn’t ask for the friend’s inventory"
        )
      }
      return res.json()
    },
    onSuccess: (_data, peerId) => {
      queryClient.invalidateQueries({ queryKey: [...peerKeys.all, "inventory", peerId] })
    },
    onError: (e: Error) => toast.error(e.message),
  })
}
