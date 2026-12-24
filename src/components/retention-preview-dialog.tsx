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
import {
  useRetentionPreview,
  type RetentionPreview,
  type RetentionPreviewItem,
  type RetentionPreviewOverrides,
} from "@/lib/hooks/useRetentionPreview"
import { cn } from "@/lib/utils"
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
  const meta = [item.date, ...item.reasons].filter(Boolean)
  return (
    <li className="flex items-start gap-2 px-3 py-2 text-sm">
      {item.keep ? (
        <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Trash2Icon className="mt-0.5 size-4 shrink-0 text-destructive" />
      )}
      <div className="min-w-0 flex-1">
        <p className="font-mono text-xs leading-5 [overflow-wrap:anywhere]">{item.name}</p>
        {meta.length > 0 ? (
          <p className="text-xs text-muted-foreground">{meta.join(" · ")}</p>
        ) : null}
      </div>
      <Badge variant={item.keep ? "success" : "destructive"} className="shrink-0">
        {item.keep ? "Keep" : "Delete"}
      </Badge>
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
        <Alert variant="warning">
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
          <ul className="divide-y overflow-y-auto rounded-md border sm:max-h-[45vh]">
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

          {preview.isLoading ? null : (
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => preview.refetch()}
                disabled={preview.isFetching}
              >
                <RefreshCwIcon className={cn(preview.isFetching && "animate-spin")} />
                Refresh
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
