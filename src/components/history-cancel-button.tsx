"use client"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { LoadingButton } from "@/components/ui/loading-button"
import { useCancelRun } from "@/lib/hooks/useHistory"
import { BanIcon } from "lucide-react"
import { useState } from "react"

/**
 * "Cancel run" with confirmation. Aborts the run's child processes; the run
 * ends `failed` with "Cancelled by user" and no failure webhook fires.
 */
export function CancelRunButton({
  historyId,
  size = "sm",
  variant = "outline",
  className,
}: {
  historyId: string
  size?: "sm" | "default" | "icon"
  variant?: "outline" | "ghost" | "destructive"
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const cancelRun = useCancelRun()

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          size={size}
          variant={variant}
          className={className}
          disabled={cancelRun.isPending}
          aria-label={size === "icon" ? "Cancel run" : undefined}
          title={size === "icon" ? "Cancel run" : undefined}
        >
          <BanIcon className={size === "icon" ? "h-4 w-4" : "h-3.5 w-3.5"} />
          {size === "icon" ? null : "Cancel run"}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this run?</AlertDialogTitle>
          <AlertDialogDescription>
            LazyBackup stops the transfer and marks the run failed. Partial
            artifacts and staged temp files are cleaned up, and this backup&apos;s
            linked copies will not run for it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={cancelRun.isPending}>
            Keep running
          </AlertDialogCancel>
          <LoadingButton
            type="button"
            variant="destructive"
            isLoading={cancelRun.isPending}
            loadingText="Cancelling..."
            onClick={() =>
              cancelRun.mutate(historyId, {
                onSuccess: () => setOpen(false),
              })
            }
          >
            Cancel run
          </LoadingButton>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
