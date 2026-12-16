"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { ConfigExportCard } from "@/components/settings-about"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import {
  SettingsLoadError,
  SettingsLoadingCard,
} from "@/components/settings/settings-state"
import { useSettings } from "@/lib/hooks/useSettings"

export function MaintenanceSection() {
  const settingsQuery = useSettings()
  const [localHistoryRetentionDays, setLocalHistoryRetentionDays] =
    useState("0")
  const [localHistoryKeepPerBackup, setLocalHistoryKeepPerBackup] =
    useState("50")

  const settingsReady = settingsQuery.hasLoaded
  const savedHistoryRetentionDays =
    settingsQuery.settings.historyRetentionDays || "0"
  const savedHistoryKeepPerBackup =
    settingsQuery.settings.historyKeepPerBackup || "50"

  useEffect(() => {
    if (!settingsQuery.hasLoaded) return
    setLocalHistoryRetentionDays(savedHistoryRetentionDays)
    setLocalHistoryKeepPerBackup(savedHistoryKeepPerBackup)
  }, [
    settingsQuery.hasLoaded,
    savedHistoryRetentionDays,
    savedHistoryKeepPerBackup,
  ])

  const maintenanceDirty =
    localHistoryRetentionDays.trim() !== savedHistoryRetentionDays ||
    localHistoryKeepPerBackup.trim() !== savedHistoryKeepPerBackup

  const handleSaveMaintenance = async () => {
    const days = localHistoryRetentionDays.trim()
    const keep = localHistoryKeepPerBackup.trim()
    if (days && !/^\d+$/.test(days)) {
      toast.error(
        "History retention must be a whole number of days (0 = keep forever)"
      )
      return
    }
    if (keep && !/^\d+$/.test(keep)) {
      toast.error("Runs kept per backup must be a whole number")
      return
    }
    const values: Record<string, string> = {}
    if (days !== savedHistoryRetentionDays) {
      values.historyRetentionDays = days
    }
    if (keep !== savedHistoryKeepPerBackup) {
      values.historyKeepPerBackup = keep
    }
    try {
      await settingsQuery.updateSettings.mutateAsync({
        values,
        label: "Maintenance settings",
      })
    } catch {
      // toast in hook
    }
  }

  return (
    <div className="space-y-6">
      {!settingsReady ? (
        <>
          <SettingsLoadError settingsQuery={settingsQuery} />
          {!settingsQuery.isError ? <SettingsLoadingCard /> : null}
        </>
      ) : (
        <Card id="maintenance" className="w-full scroll-mt-24">
          <CardHeader>
            <CardTitle>History cleanup</CardTitle>
            <CardDescription>
              Keep long-running instances small. A cleanup pass runs
              automatically once a day; you can also run it now.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label htmlFor="historyRetentionDays">
                  Delete finished runs older than (days)
                </Label>
                <Input
                  id="historyRetentionDays"
                  type="number"
                  min={0}
                  max={3650}
                  value={localHistoryRetentionDays}
                  onChange={(e) =>
                    setLocalHistoryRetentionDays(e.target.value)
                  }
                  placeholder="0"
                  className="mt-1"
                />
                <p className="mt-1 text-sm text-muted-foreground">
                  0 keeps every run. Only runs whose artifact is already gone
                  are removed — restorable runs are never touched. Old finished
                  restore attempts are pruned too, keeping the latest
                  successful restore per backup.
                </p>
              </div>
              <div>
                <Label htmlFor="historyKeepPerBackup">
                  Always keep the newest runs per backup
                </Label>
                <Input
                  id="historyKeepPerBackup"
                  type="number"
                  min={0}
                  max={100000}
                  value={localHistoryKeepPerBackup}
                  onChange={(e) =>
                    setLocalHistoryKeepPerBackup(e.target.value)
                  }
                  placeholder="50"
                  className="mt-1"
                />
                <p className="mt-1 text-sm text-muted-foreground">
                  Minimum history per backup, whatever its age. Default 50.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <LoadingButton
                type="button"
                onClick={() => void handleSaveMaintenance()}
                isLoading={settingsQuery.updateSettings.isPending}
                loadingText="Saving…"
                disabled={!maintenanceDirty}
              >
                Save changes
              </LoadingButton>
              <LoadingButton
                type="button"
                variant="outline"
                onClick={() =>
                  void settingsQuery.runMaintenance
                    .mutateAsync()
                    .catch(() => {})
                }
                isLoading={settingsQuery.runMaintenance.isPending}
                loadingText="Cleaning up…"
              >
                Clean up now
              </LoadingButton>
              <span className="text-xs text-muted-foreground">
                {maintenanceDirty ? "Unsaved changes" : "All changes saved"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Logs older than 30 days keep only their last 16 KB (backup and
              restore logs). Each pass also prunes the audit log after 180 days
              and checkpoints the database, compacting it when the freelist is
              large enough to make VACUUM worthwhile.
            </p>
          </CardContent>
        </Card>
      )}

      <ConfigExportCard />
    </div>
  )
}
