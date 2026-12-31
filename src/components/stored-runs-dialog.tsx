"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DetailActionButton } from "@/components/ui/detail-actions"
import { LoadingButton } from "@/components/ui/loading-button"
import { useRetentionPreview } from "@/lib/hooks/useRetentionPreview"
import {
  useImportStoredRuns,
  useStoredRuns,
  type StoredRunItem,
} from "@/lib/hooks/useStoredRuns"
import { formatBytes } from "@/lib/utils"
import { format } from "date-fns"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  SearchIcon,
} from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"

function kindLabel(item: StoredRunItem): string {
  if (item.kind === "dedup") return "Deduplicated"
  if (item.kind === "archive") return item.encrypted ? "Encrypted archive" : "Archive"
  return "Folder tree"
}

function itemTitle(item: StoredRunItem): string {
  if (item.versionName) return item.versionName
  if (item.kind === "tree") return "Destination folder"
  return item.name
}

function formatItemTime(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return "unknown time"
  return format(date, "PPp")
}

function retentionSummary(preview: {
  mode: string | null
  keepCount: number
  deleteCount: number
}): string | null {
  if (preview.mode === "none" || !preview.mode) return null
  const total = preview.keepCount + preview.deleteCount
  if (total === 0) return null
  const deleted =
    preview.deleteCount > 0
      ? `${preview.deleteCount} would be deleted by the next run.`
      : "nothing would be deleted by the next run."
  return `Retention sees ${total} item(s) at this destination: ${preview.keepCount} kept, ${deleted} Imported backups count too.`
}

export function StoredRunsButton({
  backupId,
  disabled,
}: {
  backupId: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const scan = useStoredRuns(backupId, open)
  const retention = useRetentionPreview({ backupId, enabled: open })
  const importRuns = useImportStoredRuns(backupId)

  useEffect(() => {
    if (!scan.data) return
    setSelected(
      new Set(scan.data.items.filter((item) => item.complete).map((item) => item.id))
    )
  }, [scan.data])

  const toggle = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const items = scan.data?.items ?? []
  const allSelected = items.length > 0 && selected.size === items.length

  const doImport = async () => {
    try {
      const result = await importRuns.mutateAsync([...selected])
      if (result.imported.length > 0) {
        toast.success(
          `Imported ${result.imported.length} backup${result.imported.length === 1 ? "" : "s"}`
        )
      }
      if (result.skipped.length > 0) {
        toast.message(
          `${result.skipped.length} item(s) were not imported: ${result.skipped[0]!.reason}`
        )
      }
      setOpen(false)
    } catch {
      // The mutation error is shown inside the dialog.
    }
  }

  const retentionText = retention.data ? retentionSummary(retention.data) : null

  return (
    <>
      <DetailActionButton
        type="button"
        disabled={disabled}
        onClick={() => setOpen(true)}
        title="Find backups in storage that History does not know"
      >
        <SearchIcon />
        Find backups in storage
      </DetailActionButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Find backups in storage</DialogTitle>
            <DialogDescription>
              Reads only this backup&apos;s destination and lists backups that have no
              history row. Nothing is changed until you confirm the import.
            </DialogDescription>
          </DialogHeader>

          {scan.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2Icon className="h-4 w-4 animate-spin" />
              Looking in storage…
            </div>
          ) : scan.isError ? (
            <Alert variant="destructive">
              <AlertTriangleIcon />
              <AlertTitle>Could not read the destination</AlertTitle>
              <AlertDescription>
                {scan.error instanceof Error ? scan.error.message : "Unknown error"}
              </AlertDescription>
            </Alert>
          ) : scan.data ? (
            <div className="min-w-0 space-y-3">
              {scan.data.warnings.length > 0 ? (
                <Alert variant="warning">
                  <AlertTriangleIcon />
                  <AlertTitle>Skipped some entries</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4">
                      {scan.data.warnings.map((warning) => (
                        <li key={warning} className="break-words">
                          {warning}
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              ) : null}

              {items.length === 0 ? (
                <Alert>
                  <CheckCircle2Icon />
                  <AlertTitle>Nothing new in storage</AlertTitle>
                  <AlertDescription>
                    Every complete backup found at this destination already has a history
                    row.
                  </AlertDescription>
                </Alert>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2 text-sm">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={allSelected}
                        onChange={() =>
                          setSelected(
                            allSelected
                              ? new Set()
                              : new Set(items.map((item) => item.id))
                          )
                        }
                      />
                      Select all
                    </label>
                    <span className="text-xs text-muted-foreground">
                      {selected.size} of {items.length} selected
                    </span>
                  </div>
                  <ul className="divide-y overflow-y-auto rounded-md border sm:max-h-[45vh]">
                    {items.map((item) => (
                      <li key={item.id} className="flex items-start gap-3 px-3 py-2 text-sm">
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 shrink-0 accent-primary"
                          checked={selected.has(item.id)}
                          onChange={() => toggle(item.id)}
                          aria-label={`Select ${itemTitle(item)}`}
                        />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">
                              {itemTitle(item)}
                            </span>
                            <Badge variant="muted">{kindLabel(item)}</Badge>
                            {!item.complete ? (
                              <Badge variant="warning">May be incomplete</Badge>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                            <span>{formatItemTime(item.createdAt)}</span>
                            {item.totalSize != null ? (
                              <span>{formatBytes(item.totalSize)}</span>
                            ) : null}
                            {item.fileCount != null ? (
                              <span>
                                {item.fileCount} file{item.fileCount === 1 ? "" : "s"}
                              </span>
                            ) : null}
                          </div>
                          <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {item.artifactPath}
                          </p>
                          {!item.complete ? (
                            <p className="text-xs text-muted-foreground">
                              Plain folder copies have no completion mark. Check the date
                              and contents before importing.
                            </p>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {retentionText ? (
                <Alert variant={retention.data && retention.data.deleteCount > 0 ? "warning" : "info"}>
                  <AlertTriangleIcon />
                  <AlertTitle>Retention counts imported backups</AlertTitle>
                  <AlertDescription>{retentionText}</AlertDescription>
                </Alert>
              ) : null}
              {importRuns.isError ? (
                <Alert variant="destructive">
                  <AlertTriangleIcon />
                  <AlertTitle>Could not import</AlertTitle>
                  <AlertDescription>
                    {importRuns.error instanceof Error
                      ? importRuns.error.message
                      : "Unknown error"}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          ) : null}

          <DialogFooter className="flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void scan.refetch()}
              disabled={scan.isFetching || importRuns.isPending}
            >
              <RefreshCwIcon className={scan.isFetching ? "animate-spin" : undefined} />
              Scan again
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setOpen(false)}
              disabled={importRuns.isPending}
            >
              Cancel
            </Button>
            <LoadingButton
              type="button"
              size="sm"
              onClick={() => void doImport()}
              isLoading={importRuns.isPending}
              loadingText="Importing…"
              disabled={selected.size === 0}
            >
              Import {selected.size > 0 ? `${selected.size} ` : ""}
              backup{selected.size === 1 ? "" : "s"}
            </LoadingButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
