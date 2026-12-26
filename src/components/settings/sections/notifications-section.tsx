"use client"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { FailureWebhookSettings } from "@/components/failure-webhook-settings"
import { SuccessPingSettings } from "@/components/success-ping-settings"
import {
  SettingsLoadError,
  SettingsLoadingCard,
} from "@/components/settings/settings-state"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useSettings } from "@/lib/hooks/useSettings"

export function NotificationsSection() {
  const settingsQuery = useSettings()
  const overdueAlertsEnabled =
    settingsQuery.settings.overdueAlertsEnabled !== "false"

  const setOverdueAlertsEnabled = (checked: boolean) => {
    void settingsQuery.updateSettings
      .mutateAsync({
        values: { overdueAlertsEnabled: checked ? "true" : "false" },
        label: "Overdue backup alerts",
      })
      .catch(() => {
        // toast in hook
      })
  }

  return (
    <div className="space-y-6">
      {!settingsQuery.hasLoaded ? (
        <>
          <SettingsLoadError settingsQuery={settingsQuery} />
          {!settingsQuery.isError ? <SettingsLoadingCard /> : null}
        </>
      ) : (
        <>
          <Card id="failure-webhook" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>Failure webhook</CardTitle>
              <CardDescription>
                Notify Discord, Telegram, Uptime Kuma, ntfy, Slack, or any HTTP
                endpoint when a backup fails.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <FailureWebhookSettings settings={settingsQuery} />
              <div className="flex items-start justify-between gap-4 border-t pt-4">
                <div>
                  <Label htmlFor="overdueAlertsEnabled">
                    Alert when a backup is overdue
                  </Label>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Uses the same failure webhook to send one{" "}
                    <code className="text-xs">backup.overdue</code> alert when
                    a scheduled backup has not succeeded within its expected
                    interval plus 2 hours, or one run seems stuck. Saved immediately; does nothing
                    while the webhook URL is empty.
                  </p>
                </div>
                <Switch
                  id="overdueAlertsEnabled"
                  className="mt-1"
                  checked={overdueAlertsEnabled}
                  onCheckedChange={setOverdueAlertsEnabled}
                  disabled={settingsQuery.updateSettings.isPending}
                />
              </div>
            </CardContent>
          </Card>

          <Card id="success-ping" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>Success ping</CardTitle>
              <CardDescription>
                Healthchecks.io-style ping (or any URL) when a backup succeeds.
                Independent of the failure webhook.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <SuccessPingSettings settings={settingsQuery} />
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
