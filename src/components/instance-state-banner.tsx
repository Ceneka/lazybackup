"use client"

import { ConfirmActionDialog } from "@/components/settings/confirm-action-dialog"
import { Button } from "@/components/ui/button"
import { useResumeSchedules, useSchedulerStatus } from "@/lib/hooks/useScheduler"
import { AlertTriangleIcon } from "lucide-react"
import { toast } from "sonner"

/**
 * Shown on every page while no backup runs by itself: after a recovery, until
 * someone resumes the schedules, or when startup failed. Cannot be dismissed.
 */
export function InstanceStateBanner() {
  const { data } = useSchedulerStatus()
  const resume = useResumeSchedules()

  if (data?.startup.status === "failed") {
    return (
      <Banner>
        <span className="font-medium">LazyBackup did not finish starting.</span>{" "}
        Scheduled backups may not run. Fix the cause and restart it.
        {data.startup.error ? (
          <span className="mt-1 block break-words font-mono text-xs">{data.startup.error}</span>
        ) : null}
      </Banner>
    )
  }
  if (!data?.paused) return null

  const snapshotAt = data.pause?.snapshotAt ? new Date(data.pause.snapshotAt) : null
  const from =
    snapshotAt && !Number.isNaN(snapshotAt.getTime()) ? ` of ${snapshotAt.toLocaleString()}` : ""

  return (
    <Banner
      action={
        <ConfirmActionDialog
          title="Resume schedules?"
          description={
            <p>
              Make sure the original LazyBackup is off for good. Two instances with the same
              backups write to the same destinations, and each one deletes files the other needs.
            </p>
          }
          confirmLabel="Resume schedules"
          pendingLabel="Resuming…"
          onConfirm={async () => {
            try {
              await resume.mutateAsync()
              toast.success("Schedules resumed")
            } catch (error) {
              toast.error(error instanceof Error ? error.message : "Failed to resume schedules")
              throw error
            }
          }}
        >
          <Button size="sm">Resume schedules</Button>
        </ConfirmActionDialog>
      }
    >
      <span className="font-medium">Schedules are paused.</span> This LazyBackup was recovered from
      a backup{from}. Scheduled runs, retries, checks and retention wait until you confirm that the
      original is off. You can restore files now. For newer backups in storage, open a backup and use
      &ldquo;Find backups in storage&rdquo;.
    </Banner>
  )
}

function Banner({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div
      role="status"
      className="border-b border-amber-500/40 bg-amber-500/10 text-sm text-amber-950 dark:text-amber-100"
    >
      <div className="container mx-auto flex flex-wrap items-center gap-3 px-4 py-2.5">
        <AlertTriangleIcon className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <p className="min-w-0 flex-1 basis-64">{children}</p>
        {action}
      </div>
    </div>
  )
}
