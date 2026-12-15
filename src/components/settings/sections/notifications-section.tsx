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
import { useSettings } from "@/lib/hooks/useSettings"

export function NotificationsSection() {
  const settingsQuery = useSettings()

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
            <CardContent>
              <FailureWebhookSettings settings={settingsQuery} />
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
