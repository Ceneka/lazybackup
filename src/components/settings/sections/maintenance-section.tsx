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

const VERIFY_QUICK_DAYS_KEY = "dedupVerifyIntervalDays"
const VERIFY_DEEP_DAYS_KEY = "dedupDeepVerifyIntervalDays"
const MAX_VERIFY_DAYS = 365

export function MaintenanceSection() {
  const settingsQuery = useSettings()
  const [localHistoryRetentionDays, setLocalHistoryRetentionDays] =
    useState("0")
  const [localHistoryKeepPerBackup, setLocalHistoryKeepPerBackup] =
    useState("50")
  const [localVerifyQuickDays, setLocalVerifyQuickDays] = useState("7")
  const [localVerifyDeepDays, setLocalVerifyDeepDays] = useState("0")

  const settingsReady = settingsQuery.hasLoaded
  const savedHistoryRetentionDays =
    settingsQuery.settings.historyRetentionDays || "0"
  const savedHistoryKeepPerBackup =
    settingsQuery.settings.historyKeepPerBackup || "50"
  const savedVerifyQuickDays =
    settingsQuery.settings[VERIFY_QUICK_DAYS_KEY]?.trim() || "7"
  const savedVerifyDeepDays =
    settingsQuery.settings[VERIFY_DEEP_DAYS_KEY]?.trim() || "0"

  useEffect(() => {
    if (!settingsQuery.hasLoaded) return
    setLocalHistoryRetentionDays(savedHistoryRetentionDays)
    setLocalHistoryKeepPerBackup(savedHistoryKeepPerBackup)
    setLocalVerifyQuickDays(savedVerifyQuickDays)
    setLocalVerifyDeepDays(savedVerifyDeepDays)
  }, [
    settingsQuery.hasLoaded,
    savedHistoryRetentionDays,
    savedHistoryKeepPerBackup,
    savedVerifyQuickDays,
    savedVerifyDeepDays,
  ])

  const maintenanceDirty =
    localHistoryRetentionDays.trim() !== savedHistoryRetentionDays ||
    localHistoryKeepPerBackup.trim() !== savedHistoryKeepPerBackup

  const verifyDirty =
    localVerifyQuickDays.trim() !== savedVerifyQuickDays ||
    localVerifyDeepDays.trim() !== savedVerifyDeepDays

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

  const handleSaveVerify = async () => {
    const quick = localVerifyQuickDays.trim()
    const deep = localVerifyDeepDays.trim()
    for (const [label, value] of [
      ["Quick check interval", quick],
      ["Deep check interval", deep],
    ] as const) {
      if (!/^\d+$/.test(value) || Number(value) > MAX_VERIFY_DAYS) {
        toast.error(
          `${label} must be a whole number of days between 0 and ${MAX_VERIFY_DAYS} (0 = off)`
        )
        return
      }
    }
    const values: Record<string, string> = {}
    if (quick !== savedVerifyQuickDays) {
      values[VERIFY_QUICK_DAYS_KEY] = quick
    }
    if (deep !== savedVerifyDeepDays) {
      values[VERIFY_DEEP_DAYS_KEY] = deep
    }
    try {
      await settingsQuery.updateSettings.mutateAsync({
        values,
        label: "Verification settings",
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
        <>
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
                    className="mt-2"
                  />
                  <p className="mt-1.5 text-xs text-muted-foreground">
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
                    className="mt-2"
                  />
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Minimum history per backup, whatever its age. Default 50.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <LoadingButton
                  type="button"
                  onClick={() => void handleSaveMaintenance()}
                  isLoading={
                    settingsQuery.updateSettings.isPending &&
                    settingsQuery.updateSettings.variables?.label ===
                      "Maintenance settings"
                  }
                  loadingText="Saving…"
                  disabled={
                    !maintenanceDirty || settingsQuery.updateSettings.isPending
                  }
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

          <Card id="dedup-verify" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>Deduplicated storage checks</CardTitle>
              <CardDescription>
                Scheduled integrity checks for backups that use deduplicated
                storage. 0 turns a check off.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label htmlFor="dedupVerifyIntervalDays">
                    Quick check every (days)
                  </Label>
                  <Input
                    id="dedupVerifyIntervalDays"
                    type="number"
                    min={0}
                    max={MAX_VERIFY_DAYS}
                    value={localVerifyQuickDays}
                    onChange={(e) => setLocalVerifyQuickDays(e.target.value)}
                    placeholder="7"
                    className="mt-2"
                  />
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Checks manifests, indexes and chunk locations. Reads
                    metadata only. Default 7.
                  </p>
                </div>
                <div>
                  <Label htmlFor="dedupDeepVerifyIntervalDays">
                    Deep check every (days)
                  </Label>
                  <Input
                    id="dedupDeepVerifyIntervalDays"
                    type="number"
                    min={0}
                    max={MAX_VERIFY_DAYS}
                    value={localVerifyDeepDays}
                    onChange={(e) => setLocalVerifyDeepDays(e.target.value)}
                    placeholder="0"
                    className="mt-2"
                  />
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Reads every pack and checks every chunk. On S3 this can
                    cost traffic. Default 0 (off).
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <LoadingButton
                  type="button"
                  onClick={() => void handleSaveVerify()}
                  isLoading={
                    settingsQuery.updateSettings.isPending &&
                    settingsQuery.updateSettings.variables?.label ===
                      "Verification settings"
                  }
                  loadingText="Saving…"
                  disabled={
                    !verifyDirty || settingsQuery.updateSettings.isPending
                  }
                >
                  Save changes
                </LoadingButton>
                <span className="text-xs text-muted-foreground">
                  {verifyDirty ? "Unsaved changes" : "All changes saved"}
                </span>
              </div>
            </CardContent>
          </Card>
        </>
      )}

      <ConfigExportCard />
    </div>
  )
}
