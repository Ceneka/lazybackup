"use client"

import { DownloadIcon, PauseCircleIcon } from "lucide-react"
import { useEffect, useState } from "react"

import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import { Switch } from "@/components/ui/switch"
import { formatBytesShort, percentUsed } from "@/lib/bro/format"
import { formatRelativeTime } from "@/lib/bro/peer-status"
import type { PeerStoredBy, PeerSummary } from "@/lib/hooks/usePeers"

const GB = 1024 * 1024 * 1024
const MAX_LIMIT_GB = 100000

const EMPTY_STORED_BY: PeerStoredBy = {
  folders: 0,
  versions: 0,
  bytes: 0,
  lastUploadAt: null,
}

function gbText(bytes: number): string {
  return String(Math.round((bytes / GB) * 100) / 100)
}

/** Parses the GB field. `null` means "use the agreed space"; `undefined` means invalid. */
export function parseLimitGbDraft(draft: string): number | null | undefined {
  const trimmed = draft.trim().replace(",", ".")
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0 || value > MAX_LIMIT_GB)
    return undefined
  return Math.round(value * 100) / 100
}

export type TheirBackupsSectionProps = {
  peer: PeerSummary
  onSetStoreLimit: (
    peerId: string,
    storeLimitGb: number | null,
  ) => Promise<unknown>
  onSetAcceptBackups: (peerId: string, enabled: boolean) => Promise<unknown>
  onPurgeStoredBackups: (peerId: string) => Promise<unknown>
}

/**
 * What a LazyBro friend keeps on this LazyBackup: folders, versions and bytes
 * under their namespace, the owner's space cap, the accept switch and a purge.
 * Only shown for LazyBro peers; the bytes are encrypted and not readable here.
 */
export function TheirBackupsSection({
  peer,
  onSetStoreLimit,
  onSetAcceptBackups,
  onPurgeStoredBackups,
}: TheirBackupsSectionProps) {
  const friend = peer.name?.trim() || "your friend"
  const stored = peer.storedBy ?? EMPTY_STORED_BY
  const agreedBytes = peer.quotaBytes
  const limitBytes = peer.storeLimitBytes ?? agreedBytes
  const customLimitBytes = peer.storeLimitCustomBytes ?? null
  const accepting = peer.acceptBackups !== false
  const lastUpload = formatRelativeTime(stored.lastUploadAt)

  const [limitDraft, setLimitDraft] = useState(
    customLimitBytes != null ? gbText(customLimitBytes) : "",
  )
  const [savingLimit, setSavingLimit] = useState(false)
  const [togglingAccept, setTogglingAccept] = useState(false)
  const [purging, setPurging] = useState(false)
  const [purgeOpen, setPurgeOpen] = useState(false)
  const [manageOpen, setManageOpen] = useState(false)

  // Follow the server value after a save or a change from another tab.
  useEffect(() => {
    setLimitDraft(customLimitBytes != null ? gbText(customLimitBytes) : "")
  }, [customLimitBytes])

  const parsed = parseLimitGbDraft(limitDraft)
  const limitInvalid = parsed === undefined

  const saveLimit = async (storeLimitGb: number | null) => {
    setSavingLimit(true)
    try {
      await onSetStoreLimit(peer.id, storeLimitGb)
    } catch {
      // toast in usePeers
    } finally {
      setSavingLimit(false)
    }
  }

  const toggleAccept = async (enabled: boolean) => {
    setTogglingAccept(true)
    try {
      await onSetAcceptBackups(peer.id, enabled)
    } catch {
      // toast in usePeers
    } finally {
      setTogglingAccept(false)
    }
  }

  // A rejection keeps the confirm dialog open (retry or cancel); the hook toasts the error.
  const confirmPurge = async () => {
    setPurging(true)
    try {
      await onPurgeStoredBackups(peer.id)
    } finally {
      setPurging(false)
    }
  }

  const limitLabel = customLimitBytes == null ? "agreed" : "your limit"

  return (
    <section
      aria-labelledby={`their-backups-${peer.id}`}
      className="space-y-3 border-t pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h4
          id={`their-backups-${peer.id}`}
          className="flex min-w-0 items-start gap-1.5 text-sm font-medium"
        >
          <DownloadIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          {friend}’s backups on this disk
        </h4>
        <label
          htmlFor={`accept-backups-${peer.id}`}
          className="flex items-center gap-2 text-sm text-muted-foreground max-sm:w-full max-sm:justify-between"
        >
          Accept new backups
          <Switch
            id={`accept-backups-${peer.id}`}
            checked={accepting}
            disabled={togglingAccept}
            onCheckedChange={(next) => void toggleAccept(next)}
          />
        </label>
      </div>

      <div className="space-y-1.5">
        <Progress
          value={percentUsed(stored.bytes, limitBytes)}
          aria-label={`Space used by ${friend}’s backups here`}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {stored.folders} folder{stored.folders === 1 ? "" : "s"} ·{" "}
            {stored.versions} version{stored.versions === 1 ? "" : "s"} · last
            upload {lastUpload ?? "none yet"}
          </span>
          <span className="flex items-center gap-2 tabular-nums">
            {formatBytesShort(stored.bytes)} of {formatBytesShort(limitBytes)} (
            {limitLabel})
            <Button
              type="button"
              variant="link"
              size="sm"
              className="h-auto px-0 py-1 text-xs max-md:h-auto"
              onClick={() => setManageOpen(true)}
            >
              Manage
            </Button>
          </span>
        </div>
      </div>

      {!accepting ? (
        <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
          <PauseCircleIcon className="mt-px h-3.5 w-3.5 shrink-0" />
          Paused: {friend}’s LazyBro can’t add backups here. Restores and
          cleanup still work.
        </p>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Encrypted with {friend}’s keys — you can’t open them.
      </p>

      <Dialog open={manageOpen} onOpenChange={setManageOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Space for {friend}’s backups</DialogTitle>
            <DialogDescription>
              {formatBytesShort(stored.bytes)} used of{" "}
              {formatBytesShort(limitBytes)} ({limitLabel}).
            </DialogDescription>
          </DialogHeader>

          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (parsed === undefined) return
              void saveLimit(parsed)
            }}
          >
            <Label htmlFor={`store-limit-${peer.id}`}>Limit (GB)</Label>
            <div className="flex gap-2">
              <Input
                id={`store-limit-${peer.id}`}
                type="number"
                inputMode="decimal"
                min={0}
                step="0.5"
                placeholder={`Same as agreed (${gbText(agreedBytes)} GB)`}
                value={limitDraft}
                aria-invalid={limitInvalid || undefined}
                onChange={(event) => setLimitDraft(event.target.value)}
              />
              <LoadingButton
                type="submit"
                variant="outline"
                isLoading={savingLimit}
                loadingText="Saving…"
                disabled={limitInvalid}
              >
                Set limit
              </LoadingButton>
            </div>
            {limitInvalid ? (
              <p className="text-xs text-destructive">
                Enter a number of GB above 0, or leave it empty to use the
                agreed space.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Empty uses the agreed {gbText(agreedBytes)} GB. A limit can only
                lower it.
                {customLimitBytes != null ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                      disabled={savingLimit}
                      onClick={() => void saveLimit(null)}
                    >
                      Use agreed space
                    </button>
                  </>
                ) : null}
              </p>
            )}
          </form>

          <div className="flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-xs text-muted-foreground">
              Delete every folder and version {friend} keeps here. Can’t be
              undone.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                setManageOpen(false)
                setPurgeOpen(true)
              }}
            >
              Delete their backups here
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <DeleteConfirmationDialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        hideTrigger
        title={`Delete ${friend}’s backups here?`}
        description={`Every folder and version ${friend} stores on this LazyBackup is deleted now. This can’t be undone. Their LazyBro will keep running, and new backups will start again from scratch. Backups that point to ${friend} aren’t affected.`}
        onConfirm={confirmPurge}
        isDeleting={purging}
        buttonText="Delete their backups here"
      />
    </section>
  )
}
