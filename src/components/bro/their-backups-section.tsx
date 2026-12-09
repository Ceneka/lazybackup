"use client"

import { HardDriveIcon } from "lucide-react"
import { useEffect, useState } from "react"

import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import { Button } from "@/components/ui/button"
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

const EMPTY_STORED_BY: PeerStoredBy = { folders: 0, versions: 0, bytes: 0, lastUploadAt: null }

function gbText(bytes: number): string {
  return String(Math.round((bytes / GB) * 100) / 100)
}

/** Parses the GB field. `null` means "use the agreed space"; `undefined` means invalid. */
export function parseLimitGbDraft(draft: string): number | null | undefined {
  const trimmed = draft.trim().replace(",", ".")
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0 || value > MAX_LIMIT_GB) return undefined
  return Math.round(value * 100) / 100
}

export type TheirBackupsSectionProps = {
  peer: PeerSummary
  onSetStoreLimit: (peerId: string, storeLimitGb: number | null) => Promise<unknown>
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
    customLimitBytes != null ? gbText(customLimitBytes) : ""
  )
  const [savingLimit, setSavingLimit] = useState(false)
  const [togglingAccept, setTogglingAccept] = useState(false)
  const [purging, setPurging] = useState(false)
  const [purgeOpen, setPurgeOpen] = useState(false)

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

  return (
    <section
      aria-labelledby={`their-backups-${peer.id}`}
      className="space-y-3 rounded-md border bg-muted/30 p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h4 id={`their-backups-${peer.id}`} className="text-sm font-medium">
            Their backups here
          </h4>
          <p className="text-xs text-muted-foreground">
            Encrypted folders {friend} keeps on this LazyBackup. You can’t open
            them, and they can’t be read without their keys.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label
            htmlFor={`accept-backups-${peer.id}`}
            className="text-sm"
          >
            Accept their backups
          </label>
          <Switch
            id={`accept-backups-${peer.id}`}
            checked={accepting}
            disabled={togglingAccept}
            onCheckedChange={(next) => void toggleAccept(next)}
          />
        </div>
      </div>

      {!accepting ? (
        <p className="rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
          Paused. {friend}’s LazyBro can’t add backups here until you turn this
          back on. Restores and cleanup still work.
        </p>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs text-muted-foreground">Folders</dt>
          <dd className="tabular-nums">{stored.folders}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Versions</dt>
          <dd className="tabular-nums">{stored.versions}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Size</dt>
          <dd className="tabular-nums">{formatBytesShort(stored.bytes)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Last upload</dt>
          <dd>{lastUpload ?? "None yet"}</dd>
        </div>
      </dl>

      <div className="space-y-1.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <HardDriveIcon className="h-3.5 w-3.5" />
            Space for their backups
          </span>
          <span className="tabular-nums">
            {formatBytesShort(stored.bytes)} of {formatBytesShort(limitBytes)}
            {customLimitBytes == null ? " (agreed)" : " (your limit)"}
          </span>
        </div>
        <Progress
          value={percentUsed(stored.bytes, limitBytes)}
          aria-label={`Space used by ${friend}’s backups here`}
        />
      </div>

      <form
        className="flex flex-col gap-2 sm:flex-row sm:items-end"
        onSubmit={(event) => {
          event.preventDefault()
          if (parsed === undefined) return
          void saveLimit(parsed)
        }}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor={`store-limit-${peer.id}`}>Limit (GB)</Label>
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
          {limitInvalid ? (
            <p className="text-xs text-destructive">
              Enter a number of GB above 0, or leave it empty to use the agreed space.
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Empty uses the agreed {gbText(agreedBytes)} GB. A limit can only lower it.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <LoadingButton
            type="submit"
            variant="outline"
            isLoading={savingLimit}
            loadingText="Saving…"
            disabled={limitInvalid}
          >
            Set limit
          </LoadingButton>
          {customLimitBytes != null ? (
            <Button
              type="button"
              variant="ghost"
              disabled={savingLimit}
              onClick={() => void saveLimit(null)}
            >
              Use agreed space
            </Button>
          ) : null}
        </div>
      </form>

      <div className="flex justify-end">
        <DeleteConfirmationDialog
          open={purgeOpen}
          onOpenChange={setPurgeOpen}
          title={`Delete ${friend}’s backups here?`}
          description={`Every folder and version ${friend} stores on this LazyBackup is deleted now. This can’t be undone. Their LazyBro will keep running, and new backups will start again from scratch. Backups that point to ${friend} aren’t affected.`}
          onConfirm={confirmPurge}
          isDeleting={purging}
          buttonText="Delete their backups here"
        >
          <Button type="button" variant="destructive" size="sm">
            Delete their backups here
          </Button>
        </DeleteConfirmationDialog>
      </div>
    </section>
  )
}
