"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  useRetentionPreview,
  type RetentionPreview,
  type RetentionPreviewItem,
  type RetentionPreviewOverrides,
} from "@/lib/hooks/useRetentionPreview"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  EyeIcon,
  Loader2Icon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"
import { useState } from "react"

function modeSummary(preview: RetentionPreview): string {
  const version = preview.policy.versionRetention
  if (preview.mode === "gfs" && version?.mode === "gfs") {
    return `Smart retention: newest copy of each of the last ${version.keepDaily} days, ${version.keepWeekly} ISO weeks and ${version.keepMonthly} months.`
  }
  if (preview.mode === "count" && version?.mode === "count") {
    return `Keeps the newest ${version.versionsToKeep} version folder${version.versionsToKeep === 1 ? "" : "s"}.`
  }
  const files = preview.policy.fileRetention
  if (preview.mode === "files" && files) {
    return `Deletes backup archives older than ${files.maxAge} ${files.unit}, always keeping the newest ${files.minKeep}.`
  }
  return "No retention policy is configured."
}

function PreviewItemRow({ item }: { item: RetentionPreviewItem }) {
  return (
    <li className="flex flex-wrap items-start gap-2 rounded-md border p-2 text-sm">
      {item.keep ? (
        <CheckCircle2Icon className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Trash2Icon className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
      )}
      <span className="min-w-0 flex-1 break-all font-mono text-xs">{item.name}</span>
      {item.date ? (
        <span className="text-xs text-muted-foreground">{item.date}</span>
      ) : null}
      <Badge variant={item.keep ? "success" : "destructive"}>
        {item.keep ? "Keep" : "Delete"}
      </Badge>
      {item.reasons.length > 0 ? (
        <div className="flex w-full flex-wrap gap-1 pl-6">
          {item.reasons.map((reason) => (
            <Badge key={reason} variant="muted">
              {reason}
            </Badge>
          ))}
        </div>
      ) : null}
    </li>
  )
}

function PreviewBody({ preview }: { preview: RetentionPreview }) {
  if (!preview.supported) {
    return (
      <Alert>
        <AlertTriangleIcon className="h-4 w-4" />
        <AlertTitle>Preview not available</AlertTitle>
        <AlertDescription>
          {preview.reason || "This destination cannot be listed for a preview."}
        </AlertDescription>
      </Alert>
    )
  }

  const total = preview.keepCount + preview.deleteCount
  const reason = preview.reason

  return (
    <div className="space-y-3">
      {preview.warnings.length > 0 ? (
        <Alert>
          <AlertTriangleIcon className="h-4 w-4" />
          <AlertTitle>Incomplete listing</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4">
              {preview.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {preview.mode === "none" || total === 0 ? (
        <Alert>
          <AlertTitle>Nothing would be deleted</AlertTitle>
          <AlertDescription>
            {reason || modeSummary(preview)}
            {total === 0 && preview.mode !== "none"
              ? " No versions or archives were found at the destination."
              : ""}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge variant="success">{preview.keepCount} kept</Badge>
            <Badge variant={preview.deleteCount > 0 ? "warning" : "muted"}>
              {preview.deleteCount} to delete
            </Badge>
            <span className="text-xs text-muted-foreground">
              Times in {preview.timeZone}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{modeSummary(preview)}</p>
          {preview.truncated ? (
            <p className="text-xs text-muted-foreground">
              Showing the newest {preview.items.length} of {total} entries.
            </p>
          ) : null}
          <ul className="max-h-[45vh] space-y-1 overflow-y-auto pr-1">
            {preview.items.map((item) => (
              <PreviewItemRow key={item.name} item={item} />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

/**
 * "Preview" button + dialog: lists the destination and shows which versions or
 * archives the current (or unsaved, via `overrides`) retention policy would
 * keep or delete. Read-only; nothing is deleted.
 */
export function RetentionPreviewButton({
  backupId,
  overrides,
  label = "Preview",
  size = "sm",
  variant = "outline",
  className,
}: {
  backupId: string
  overrides?: RetentionPreviewOverrides
  label?: string
  size?: React.ComponentProps<typeof Button>["size"]
  variant?: React.ComponentProps<typeof Button>["variant"]
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const preview = useRetentionPreview({ backupId, overrides, enabled: open })

  return (
    <>
      <Button
        type="button"
        variant={variant}
        size={size}
        className={className}
        onClick={() => setOpen(true)}
        disabled={!backupId}
      >
        <EyeIcon className="h-3.5 w-3.5" aria-hidden />
        <span className="ml-1">{label}</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Retention preview</DialogTitle>
            <DialogDescription>
              What the current policy would delete after the next successful run. Nothing is
              deleted by this preview.
            </DialogDescription>
          </DialogHeader>

          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => preview.refetch()}
              disabled={preview.isFetching}
            >
              {preview.isFetching ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="h-3.5 w-3.5" />
              )}
              <span className="ml-1">Refresh</span>
            </Button>
          </div>

          {preview.isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2Icon className="h-4 w-4 animate-spin" />
              Listing the destination…
            </div>
          ) : preview.isError ? (
            <Alert variant="destructive">
              <AlertTriangleIcon className="h-4 w-4" />
              <AlertTitle>Could not preview retention</AlertTitle>
              <AlertDescription>
                {preview.error instanceof Error
                  ? preview.error.message
                  : "Unknown error"}
              </AlertDescription>
            </Alert>
          ) : preview.data ? (
            <PreviewBody preview={preview.data} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
