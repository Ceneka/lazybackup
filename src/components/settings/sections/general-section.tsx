"use client"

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
import { Switch } from "@/components/ui/switch"
import {
  SettingsLoadError,
  SettingsLoadingCard,
} from "@/components/settings/settings-state"
import {
  COMMON_TIMEZONES,
  DEFAULT_TIMEZONE,
  formatInTimezone,
  isValidTimezone,
  listTimezones,
} from "@/lib/cron/format"
import { useSettings } from "@/lib/hooks/useSettings"
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_SCHEDULED_RUN_RETRIES,
  MAX_MAX_CONCURRENT_RUNS,
  MAX_SCHEDULED_RUN_RETRIES,
  MIN_MAX_CONCURRENT_RUNS,
  MIN_SCHEDULED_RUN_RETRIES,
} from "@/lib/scheduler/run-settings"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"

export function GeneralSection() {
  const settingsQuery = useSettings()
  const [localTimezone, setLocalTimezone] = useState(DEFAULT_TIMEZONE)
  const [localRunMissedAfterStartup, setLocalRunMissedAfterStartup] =
    useState(false)
  const [localMaxConcurrentRuns, setLocalMaxConcurrentRuns] = useState(
    String(DEFAULT_MAX_CONCURRENT_RUNS)
  )
  const [localScheduledRunRetries, setLocalScheduledRunRetries] = useState(
    String(DEFAULT_SCHEDULED_RUN_RETRIES)
  )
  const [timePreview, setTimePreview] = useState<string | null>(null)

  const timezoneOptions = useMemo(() => {
    const all = listTimezones()
    const preferredSet = new Set<string>(COMMON_TIMEZONES)
    // Intl.supportedValuesOf lists only canonical IDs, and Chromium omits
    // some curated zones (America/Argentina/Buenos_Aires, UTC) that every
    // runtime still accepts, so keep any common zone Intl can format.
    const preferred = [...COMMON_TIMEZONES].filter(
      (tz) => all.includes(tz) || isValidTimezone(tz)
    )
    const rest = all.filter((tz) => !preferredSet.has(tz))
    return { preferred, rest }
  }, [])

  const settingsReady = settingsQuery.hasLoaded
  const savedTimezone = settingsQuery.settings.timezone || DEFAULT_TIMEZONE
  const savedRunMissedAfterStartup =
    settingsQuery.settings.runMissedBackupsAfterStartup === "true"
  const savedMaxConcurrentRuns =
    settingsQuery.settings.maxConcurrentRuns || String(DEFAULT_MAX_CONCURRENT_RUNS)
  const savedScheduledRunRetries =
    settingsQuery.settings.scheduledRunRetries ||
    String(DEFAULT_SCHEDULED_RUN_RETRIES)

  // Sync local state with settings data. Depend on the individual saved values
  // so saving an unrelated setting does not overwrite unsaved edits here.
  useEffect(() => {
    if (!settingsQuery.hasLoaded) return
    setLocalTimezone(savedTimezone)
    setLocalRunMissedAfterStartup(savedRunMissedAfterStartup)
    setLocalMaxConcurrentRuns(savedMaxConcurrentRuns)
    setLocalScheduledRunRetries(savedScheduledRunRetries)
  }, [
    settingsQuery.hasLoaded,
    savedTimezone,
    savedRunMissedAfterStartup,
    savedMaxConcurrentRuns,
    savedScheduledRunRetries,
  ])

  // Preview the current time in the selected zone (client-only to avoid a
  // hydration mismatch between server and browser clocks).
  useEffect(() => {
    if (!settingsReady) return
    setTimePreview(formatInTimezone(new Date(), localTimezone))
  }, [localTimezone, settingsReady])

  const generalDirty =
    localTimezone !== savedTimezone ||
    localRunMissedAfterStartup !== savedRunMissedAfterStartup ||
    localMaxConcurrentRuns.trim() !== savedMaxConcurrentRuns ||
    localScheduledRunRetries.trim() !== savedScheduledRunRetries

  const handleSaveGeneral = async () => {
    const maxConcurrent = localMaxConcurrentRuns.trim()
    const maxConcurrentValue = Number.parseInt(maxConcurrent, 10)
    if (
      !/^\d+$/.test(maxConcurrent) ||
      maxConcurrentValue < MIN_MAX_CONCURRENT_RUNS ||
      maxConcurrentValue > MAX_MAX_CONCURRENT_RUNS
    ) {
      toast.error(
        `Run at most must be a whole number from ${MIN_MAX_CONCURRENT_RUNS} to ${MAX_MAX_CONCURRENT_RUNS}`
      )
      return
    }
    const scheduledRetries = localScheduledRunRetries.trim()
    const scheduledRetriesValue = Number.parseInt(scheduledRetries, 10)
    if (
      !/^\d+$/.test(scheduledRetries) ||
      scheduledRetriesValue < MIN_SCHEDULED_RUN_RETRIES ||
      scheduledRetriesValue > MAX_SCHEDULED_RUN_RETRIES
    ) {
      toast.error(
        `Retry count must be a whole number from ${MIN_SCHEDULED_RUN_RETRIES} to ${MAX_SCHEDULED_RUN_RETRIES}`
      )
      return
    }
    const values: Record<string, string> = {}
    if (localTimezone !== savedTimezone) values.timezone = localTimezone
    if (localRunMissedAfterStartup !== savedRunMissedAfterStartup) {
      values.runMissedBackupsAfterStartup = localRunMissedAfterStartup
        ? "true"
        : "false"
    }
    if (maxConcurrent !== savedMaxConcurrentRuns) {
      values.maxConcurrentRuns = String(maxConcurrentValue)
    }
    if (scheduledRetries !== savedScheduledRunRetries) {
      values.scheduledRunRetries = String(scheduledRetriesValue)
    }
    try {
      await settingsQuery.updateSettings.mutateAsync({
        values,
        label: "General settings",
      })
    } catch {
      // toast in hook
    }
  }

  if (!settingsReady) {
    return (
      <div className="space-y-6">
        <SettingsLoadError settingsQuery={settingsQuery} />
        {!settingsQuery.isError ? <SettingsLoadingCard /> : null}
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <Card id="general" className="w-full scroll-mt-24">
        <CardHeader>
          <CardTitle>Time &amp; schedule</CardTitle>
          <CardDescription>
            Schedules and displayed times use this timezone.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <Label htmlFor="timezone">Timezone</Label>
            <select
              id="timezone"
              value={localTimezone}
              onChange={(e) => setLocalTimezone(e.target.value)}
              className="mt-1 flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <optgroup label="Common">
                {timezoneOptions.preferred.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </optgroup>
              <optgroup label="All timezones">
                {timezoneOptions.rest.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
              </optgroup>
            </select>
            <p className="mt-1 text-sm text-muted-foreground">
              Cron schedules (e.g. <code>0 0 * * *</code> = midnight) use this
              timezone, independent of the host clock.
            </p>
            {timePreview ? (
              <p
                className="mt-1 text-xs text-muted-foreground"
                aria-live="polite"
              >
                Current time in this zone:{" "}
                <span className="font-medium text-foreground">
                  {timePreview}
                </span>
              </p>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card id="run-queue" className="w-full scroll-mt-24">
        <CardHeader>
          <CardTitle>Run queue</CardTitle>
          <CardDescription>
            How scheduled backups run and retry.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <div>
            <div className="flex items-start justify-between gap-4">
              <div>
                <Label htmlFor="runMissedBackupsAfterStartup">
                  Run missed backups after startup
                </Label>
                <p className="mt-1 text-sm text-muted-foreground">
                  After a restart, replay each backup that missed a scheduled
                  time while the app was down, one at a time.
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Off: missed runs wait for the next scheduled time.
                </p>
              </div>
              <Switch
                id="runMissedBackupsAfterStartup"
                className="mt-1"
                checked={localRunMissedAfterStartup}
                onCheckedChange={setLocalRunMissedAfterStartup}
              />
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="maxConcurrentRuns">
                Run at most N backups at once
              </Label>
              <Input
                id="maxConcurrentRuns"
                type="number"
                min={MIN_MAX_CONCURRENT_RUNS}
                max={MAX_MAX_CONCURRENT_RUNS}
                value={localMaxConcurrentRuns}
                onChange={(e) => setLocalMaxConcurrentRuns(e.target.value)}
                className="mt-1 sm:w-32"
              />
              <p className="mt-1 text-sm text-muted-foreground">
                Scheduled, catch-up and retry runs share a global queue (
                {MIN_MAX_CONCURRENT_RUNS}–{MAX_MAX_CONCURRENT_RUNS}, default{" "}
                {DEFAULT_MAX_CONCURRENT_RUNS}). Extra runs wait for a free slot.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Run now is never queued, but it occupies a slot while it runs.
              </p>
            </div>

            <div>
              <Label htmlFor="scheduledRunRetries">
                Retry failed scheduled runs
              </Label>
              <Input
                id="scheduledRunRetries"
                type="number"
                min={MIN_SCHEDULED_RUN_RETRIES}
                max={MAX_SCHEDULED_RUN_RETRIES}
                value={localScheduledRunRetries}
                onChange={(e) => setLocalScheduledRunRetries(e.target.value)}
                className="mt-1 sm:w-32"
              />
              <p className="mt-1 text-sm text-muted-foreground">
                Automatic retries ({MIN_SCHEDULED_RUN_RETRIES}–
                {MAX_SCHEDULED_RUN_RETRIES}, default{" "}
                {DEFAULT_SCHEDULED_RUN_RETRIES}) after 5, 15 and 45 minutes.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Cancelled runs, disabled backups and configuration errors are
                not retried. Pending retries resume after a restart.
              </p>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <LoadingButton
          type="button"
          onClick={() => void handleSaveGeneral()}
          isLoading={settingsQuery.updateSettings.isPending}
          loadingText="Saving…"
          disabled={!generalDirty}
        >
          Save changes
        </LoadingButton>
        <span className="text-xs text-muted-foreground">
          {generalDirty ? "Unsaved changes" : "All changes saved"}
        </span>
      </div>
    </div>
  )
}
