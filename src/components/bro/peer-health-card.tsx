"use client"

import { format } from "date-fns"
import {
  AlertTriangleIcon,
  ClockIcon,
  HardDriveIcon,
  KeyRoundIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react"
import Link from "next/link"
import { useState } from "react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge, type BadgeProps } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import { TheirBackupsSection } from "@/components/bro/their-backups-section"
import { formatBytesShort, percentUsed } from "@/lib/bro/format"
import {
  derivePeerStatus,
  formatRelativeTime,
  humanizePeerError,
  peerKindLabel,
  type PeerStatusTone,
} from "@/lib/bro/peer-status"
import type { PeerSummary } from "@/lib/hooks/usePeers"
import { toast } from "sonner"

const TONE_BADGE: Record<PeerStatusTone, BadgeProps["variant"]> = {
  online: "success",
  idle: "warning",
  never: "muted",
  attention: "destructive",
  revoked: "muted",
}

function formatStoredAt(value: string | null | undefined): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return format(date, "MMM d, HH:mm")
}

export type PeerHealthCardProps = {
  peer: PeerSummary
  onRename: (peerId: string, name: string) => Promise<unknown>
  /** `deleteNow` = delete the friend's stored copies instead of keeping them. */
  onRemove: (peerId: string, deleteNow: boolean) => Promise<unknown>
  /** Legacy fallback, only surfaced if Remove fails (C2 not available). */
  onRevoke?: (peerId: string) => Promise<unknown>
  /** Pass one sync now; shown only for full-LazyBackup peers we pull from. */
  onSyncNow?: (peerId: string) => Promise<unknown>
  /** LazyBro friends only: "Their backups here" controls (omit to hide the section). */
  onSetStoreLimit?: (
    peerId: string,
    storeLimitGb: number | null,
  ) => Promise<unknown>
  onSetAcceptBackups?: (peerId: string, enabled: boolean) => Promise<unknown>
  onPurgeStoredBackups?: (peerId: string) => Promise<unknown>
  /** Opens the recovery kit for this friend (active friends only). */
  onRecoveryKit?: (peerId: string) => void
}

/**
 * One directional card per friend: presence, both quota bars, pending uploads,
 * the friend-app error (humanized), and safe actions.
 *
 * C1 fields are optional; missing values degrade to "Waiting for … to report".
 */
export function PeerHealthCard({
  peer,
  onRename,
  onRemove,
  onRevoke,
  onSyncNow,
  onSetStoreLimit,
  onSetAcceptBackups,
  onPurgeStoredBackups,
  onRecoveryKit,
}: PeerHealthCardProps) {
  const now = Date.now()
  const friend = peer.name?.trim() || "your friend"
  const status = derivePeerStatus(peer, now)
  const errorTitle = humanizePeerError(peer.remoteLastError, friend)
  const kind = peerKindLabel(peer)
  const active = peer.status === "active"
  const friendDisconnectedAt =
    peer.status === "revoked" && peer.remoteDisconnectedAt
      ? new Date(peer.remoteDisconnectedAt)
      : null
  const pullsFromPeer =
    active && kind === "LazyBackup" && peer.transport === "mailbox"
  const showTheirBackups =
    active &&
    kind === "LazyBro app" &&
    Boolean(onSetStoreLimit && onSetAcceptBackups && onPurgeStoredBackups)
  const [syncing, setSyncing] = useState(false)

  const usedPct = percentUsed(peer.usedBytes, peer.quotaBytes)
  const remoteUsed =
    typeof peer.remoteUsedBytes === "number" && peer.remoteUsedBytes >= 0
      ? peer.remoteUsedBytes
      : null
  const remoteQuota =
    typeof peer.remoteQuotaBytes === "number" && peer.remoteQuotaBytes > 0
      ? peer.remoteQuotaBytes
      : peer.quotaBytes
  const remotePct =
    remoteUsed !== null ? percentUsed(remoteUsed, remoteQuota) : 0

  const pendingCount = peer.pendingSyncCount ?? 0
  const pendingBytes =
    typeof peer.pendingBytes === "number" && peer.pendingBytes > 0
      ? peer.pendingBytes
      : null
  const lastSeen = formatRelativeTime(peer.lastSeenAt, now)
  const pendingAge = formatRelativeTime(peer.oldestPendingAt, now)
  const storedAt = formatStoredAt(peer.remoteLastSyncAt)
  const lastSeenAbsolute = peer.lastSeenAt
    ? new Date(peer.lastSeenAt).toLocaleString()
    : undefined

  const [renameOpen, setRenameOpen] = useState(false)
  const [nameDraft, setNameDraft] = useState(peer.name)
  const [renaming, setRenaming] = useState(false)
  const [removeOpen, setRemoveOpen] = useState(false)
  const [deleteNow, setDeleteNow] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [revokeFallback, setRevokeFallback] = useState(false)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [revoking, setRevoking] = useState(false)

  const openRename = () => {
    setNameDraft(peer.name)
    setRenameOpen(true)
  }

  const submitRename = async () => {
    const next = nameDraft.trim()
    if (!next) {
      toast.error("Enter a name for this friend.")
      return
    }
    if (next === peer.name) {
      setRenameOpen(false)
      return
    }
    setRenaming(true)
    try {
      await onRename(peer.id, next)
      setRenameOpen(false)
    } catch {
      // toast in usePeers
    } finally {
      setRenaming(false)
    }
  }

  const confirmRemove = async () => {
    setRemoving(true)
    try {
      await onRemove(peer.id, deleteNow)
      setRemoveOpen(false)
      setDeleteNow(false)
      setRevokeFallback(false)
    } catch {
      setRemoveOpen(false)
      setRevokeFallback(Boolean(onRevoke))
    } finally {
      setRemoving(false)
    }
  }

  const confirmRevoke = async () => {
    if (!onRevoke) return
    setRevoking(true)
    try {
      await onRevoke(peer.id)
      setRevokeOpen(false)
    } catch {
      // toast in usePeers
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div className="space-y-4 py-5 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="min-w-0 break-words font-semibold">{friend}</h3>
            <Badge variant="muted">
              {kind}
            </Badge>
          </div>
          {active ? null : (
            <p className="text-xs text-muted-foreground">
              {friendDisconnectedAt
                ? `${friend} disconnected on ${format(friendDisconnectedAt, "MMM d, yyyy")}. Backups stored on their computer can’t be reached from here anymore. Remove this connection to clear it.`
                : "This connection is disconnected. Files already on their disk remain there."}
            </p>
          )}
        </div>

        <Badge
          variant={TONE_BADGE[status.tone]}
          title={lastSeenAbsolute}
          className="shrink-0 gap-1.5"
        >
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-current" />
          {status.label}
        </Badge>
      </div>

      <div className="space-y-4">
        {showTheirBackups ? null : (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
              <span className="flex min-w-0 items-start gap-1.5 font-medium">
                <HardDriveIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                Space {friend} uses on this disk
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatBytesShort(peer.usedBytes)} of{" "}
                {formatBytesShort(peer.quotaBytes)}
              </span>
            </div>
            <Progress
              value={usedPct}
              aria-label={`Space ${friend} uses on this disk`}
            />
          </div>
        )}

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
            <span className="flex min-w-0 items-start gap-1.5 font-medium">
              <UploadIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              Your backups on {friend}’s disk
            </span>
            {remoteUsed !== null ? (
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatBytesShort(remoteUsed)} of{" "}
                {formatBytesShort(remoteQuota)}
              </span>
            ) : null}
          </div>
          {remoteUsed !== null ? (
            <Progress
              value={remotePct}
              aria-label={`Your backups on ${friend}’s disk`}
            />
          ) : (
            <p className="text-xs text-muted-foreground">
              Waiting for {friend}’s app to report.
            </p>
          )}
          {storedAt ? (
            <p className="text-xs text-muted-foreground">
              Last sync with {friend}: {storedAt}
            </p>
          ) : null}
        </div>
      </div>

      {errorTitle ? (
        <Alert variant="destructive">
          <AlertTriangleIcon className="h-4 w-4" />
          <AlertTitle>{errorTitle}</AlertTitle>
          <AlertDescription>
            <p>
              {friend}’s LazyBro reported a problem. Backups stay on this server
              until it is fixed.
            </p>
            <details className="mt-1">
              <summary className="cursor-pointer text-xs underline underline-offset-2">
                Details
              </summary>
              <p className="mt-1 break-words text-xs">{peer.remoteLastError}</p>
            </details>
          </AlertDescription>
        </Alert>
      ) : null}

      {pendingCount > 0 ? (
        <Alert variant="warning">
          <ClockIcon className="h-4 w-4" />
          <AlertTitle>
            {pendingCount} backup{pendingCount === 1 ? "" : "s"} waiting to
            upload
          </AlertTitle>
          <AlertDescription>
            <p>
              {pendingBytes
                ? `${formatBytesShort(pendingBytes)} waiting. `
                : ""}
              {lastSeen === "just now"
                ? `${friend}’s app checked in just now.`
                : lastSeen
                  ? `${friend}’s app last checked in ${lastSeen}.`
                  : `${friend}’s app hasn’t connected yet.`}
            </p>
            {pendingAge ? (
              <p>
                The oldest has been waiting for{" "}
                {pendingAge.replace(/ ago$/, "")}.
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {showTheirBackups ? (
        <TheirBackupsSection
          peer={peer}
          onSetStoreLimit={onSetStoreLimit!}
          onSetAcceptBackups={onSetAcceptBackups!}
          onPurgeStoredBackups={onPurgeStoredBackups!}
        />
      ) : null}

      <div className="flex flex-col gap-2 pt-1 md:flex-row md:items-center md:justify-between">
        {active ? (
          <Button asChild size="sm" className="w-full md:w-auto">
            <Link href={`/backups/new?peerId=${encodeURIComponent(peer.id)}`}>
              Back up to {friend}
            </Link>
          </Button>
        ) : null}

        <div className="grid grid-cols-2 gap-2 md:ml-auto md:flex md:flex-wrap md:justify-end [&>:last-child:nth-child(odd)]:col-span-2">
          {pullsFromPeer && onSyncNow ? (
            <LoadingButton
              type="button"
              variant="outline"
              size="sm"
              isLoading={syncing}
              loadingText="Syncing…"
              onClick={async () => {
                setSyncing(true)
                try {
                  await onSyncNow(peer.id)
                } finally {
                  setSyncing(false)
                }
              }}
            >
              <RefreshCwIcon className="h-4 w-4" />
              Sync now
            </LoadingButton>
          ) : null}
          {active && onRecoveryKit ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onRecoveryKit(peer.id)}
            >
              <KeyRoundIcon className="h-4 w-4" />
              Recovery kit
            </Button>
          ) : null}
          {active ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={openRename}
            >
              <PencilIcon className="h-4 w-4" />
              Rename
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
            onClick={() => setRemoveOpen(true)}
          >
            <Trash2Icon className="h-4 w-4" />
            Remove
          </Button>
          {revokeFallback && onRevoke && active ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="border-destructive/40 text-destructive hover:text-destructive"
              onClick={() => setRevokeOpen(true)}
            >
              Revoke access
            </Button>
          ) : null}
        </div>
      </div>

      <Dialog open={renameOpen} onOpenChange={setRenameOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename {friend}</DialogTitle>
            <DialogDescription>
              This name is only shown on this LazyBackup. It doesn’t change what
              your friend sees.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`peer-name-${peer.id}`}>Friend’s name</Label>
            <Input
              id={`peer-name-${peer.id}`}
              value={nameDraft}
              maxLength={80}
              onChange={(event) => setNameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void submitRename()
                }
              }}
              autoFocus
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRenameOpen(false)}
            >
              Cancel
            </Button>
            <LoadingButton
              type="button"
              isLoading={renaming}
              loadingText="Saving…"
              onClick={() => void submitRename()}
              disabled={!nameDraft.trim()}
            >
              Save name
            </LoadingButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {friend}?</AlertDialogTitle>
            <AlertDialogDescription>
              Their LazyBro will stop sending backups. Files already on their
              disk stay there until they delete them. Backups that point to{" "}
              {friend} will be turned off.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-destructive"
              checked={deleteNow}
              onChange={(event) => setDeleteNow(event.target.checked)}
              disabled={removing}
            />
            <span>
              Delete their copies now instead of keeping them 7 days
              <span className="mt-0.5 block text-xs text-muted-foreground">
                The backups {friend} stores on this machine are kept for 7 days,
                in case they rebuild and reconnect.
              </span>
            </span>
          </label>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={removing}
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault()
                void confirmRemove()
              }}
            >
              {removing ? "Removing…" : "Remove"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={revokeOpen} onOpenChange={setRevokeOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke access for {friend}?</AlertDialogTitle>
            <AlertDialogDescription>
              Backups to this friend will stop. Staged data stays on this server
              until the friend is removed. Their app will show a disconnected
              state on its next check-in.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={revoking}
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={(event) => {
                event.preventDefault()
                void confirmRevoke()
              }}
            >
              {revoking ? "Revoking…" : "Revoke access"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
