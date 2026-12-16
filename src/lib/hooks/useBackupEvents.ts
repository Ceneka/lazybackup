"use client"

import type { BackupEvent, LazyBackupEvent, RunProgressEvent } from "@/lib/events/backup-events"
import { appendLiveLogCache } from "@/lib/hooks/useLiveRunLog"
import { backupKeys, type Backup } from "@/lib/hooks/useBackups"
import { useAuthStatus } from "@/lib/hooks/useAuth"
import { peerKeys, type PeersResponse } from "@/lib/hooks/usePeers"
import { backupFinishedToast } from "@/lib/backup/delivery-state"
import {
  friendAppKind,
  resolveFriendName,
  resolvePeer,
  type FriendAppKind,
} from "@/lib/peer/friend-copy"
import { useQueryClient } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import { useEffect, useRef } from "react"
import { toast } from "sonner"

function invalidateBackupQueries(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: ["history"] })
  void queryClient.invalidateQueries({ queryKey: backupKeys.all })
  void queryClient.invalidateQueries({ queryKey: ["historyStats"] })
  void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
  void queryClient.invalidateQueries({ queryKey: ["status"] })
}

function invalidateRestoreQueries(queryClient: ReturnType<typeof useQueryClient>) {
  void queryClient.invalidateQueries({ queryKey: ["restores"] })
  void queryClient.invalidateQueries({ queryKey: ["history"] })
  void queryClient.invalidateQueries({ queryKey: ["historyStats"] })
  void queryClient.invalidateQueries({ queryKey: ["dashboard"] })
  void queryClient.invalidateQueries({ queryKey: ["status"] })
}

/**
 * Resolve the friend behind a config from cached queries. The event only
 * carries the config id + mailboxPending, so this avoids an extra fetch on
 * every finished run (and falls back to a lone active peer).
 */
function friendForConfig(
  queryClient: ReturnType<typeof useQueryClient>,
  configId: string
): { name: string; kind: FriendAppKind | null } {
  const backups = queryClient.getQueryData<Backup[]>(backupKeys.lists())
  const config = backups?.find((backup) => backup.id === configId)
  const peers = queryClient.getQueryData<PeersResponse>(peerKeys.all)?.peers
  const peerId = config?.destinationPeerId || null
  const peer = resolvePeer(peers, peerId)
  return {
    name: resolveFriendName(peers, peerId),
    kind: peer ? friendAppKind(peer) : null,
  }
}

function toastFinished(
  event: BackupEvent,
  queryClient: ReturnType<typeof useQueryClient>,
  onView: (historyId: string) => void
) {
  const action = {
    label: "View",
    onClick: () => onView(event.historyId),
  }
  if (event.status === "failed") {
    toast.error(`Backup ${event.backupName} failed`, {
      description: event.errorMessage || undefined,
      action,
    })
    return
  }
  if (event.mailboxPending) {
    const friend = friendForConfig(queryClient, event.configId)
    const copy = backupFinishedToast({
      state: "waiting",
      friendName: friend.name,
      kind: friend.kind,
    })
    toast.info(copy?.title || `Saved on this server — waiting for ${friend.name}`, {
      description: copy?.description,
      action,
    })
    return
  }
  toast.success(`Backup ${event.backupName} finished`, { action })
}

/**
 * Subscribe to GET /api/events and keep history/dashboard/live-log queries fresh.
 * Returns null; mount once from AppShell.
 */
export function BackupEventsProvider() {
  const queryClient = useQueryClient()
  const router = useRouter()
  const auth = useAuthStatus()
  const sawOpen = useRef(false)

  const locked = Boolean(auth.data?.authEnabled && !auth.data?.authenticated)

  useEffect(() => {
    if (locked) return

    const source = new EventSource("/api/events")

    const parse = (raw: MessageEvent<string>): LazyBackupEvent | null => {
      try {
        return JSON.parse(raw.data) as LazyBackupEvent
      } catch {
        return null
      }
    }

    const onBackupEvent = (raw: MessageEvent<string>) => {
      const event = parse(raw)
      if (!event || (event.type !== "backup.started" && event.type !== "backup.finished")) {
        return
      }
      invalidateBackupQueries(queryClient)
      if (event.type === "backup.finished") {
        toastFinished(event, queryClient, (id) => router.push(`/history/${id}`))
      }
    }

    const onRestoreEvent = (raw: MessageEvent<string>) => {
      const event = parse(raw)
      if (
        !event ||
        (event.type !== "restore.started" && event.type !== "restore.finished")
      ) {
        return
      }
      invalidateRestoreQueries(queryClient)
    }

    const onProgress = (raw: MessageEvent<string>) => {
      const event = parse(raw)
      if (!event || event.type !== "run.progress") return
      const progress = event as RunProgressEvent
      appendLiveLogCache(queryClient, progress)
    }

    source.addEventListener("backup.started", onBackupEvent)
    source.addEventListener("backup.finished", onBackupEvent)
    source.addEventListener("restore.started", onRestoreEvent)
    source.addEventListener("restore.finished", onRestoreEvent)
    source.addEventListener("run.progress", onProgress)
    source.onopen = () => {
      if (sawOpen.current) {
        invalidateBackupQueries(queryClient)
        invalidateRestoreQueries(queryClient)
      }
      sawOpen.current = true
    }
    source.onerror = () => {
      /* EventSource reconnects on its own */
    }

    return () => {
      source.removeEventListener("backup.started", onBackupEvent)
      source.removeEventListener("backup.finished", onBackupEvent)
      source.removeEventListener("restore.started", onRestoreEvent)
      source.removeEventListener("restore.finished", onRestoreEvent)
      source.removeEventListener("run.progress", onProgress)
      source.close()
    }
  }, [locked, queryClient, router])

  return null
}
