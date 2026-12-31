"use client"

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { FailureWebhookSettings } from "@/components/failure-webhook-settings"
import { NotificationChannelsSettings } from "@/components/notification-channels-settings"
import { SuccessPingSettings } from "@/components/success-ping-settings"
import {
  SettingsLoadError,
  SettingsLoadingCard,
} from "@/components/settings/settings-state"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Switch } from "@/components/ui/switch"
import { useSettings } from "@/lib/hooks/useSettings"
import { useEffect, useState } from "react"

export function NotificationsSection() {
  const settingsQuery = useSettings()
  const overdueAlertsEnabled =
    settingsQuery.settings.overdueAlertsEnabled !== "false"
  const failureWebhookWarnings =
    settingsQuery.settings.failureWebhookWarnings === "true"

  const savedInstanceName = settingsQuery.settings.instanceName || ""
  const savedPublicUrl = settingsQuery.settings.publicUrl || ""
  const [instanceName, setInstanceName] = useState(savedInstanceName)
  const [publicUrl, setPublicUrl] = useState(savedPublicUrl)

  useEffect(() => {
    if (!settingsQuery.hasLoaded) return
    setInstanceName(savedInstanceName)
    setPublicUrl(savedPublicUrl)
  }, [settingsQuery.hasLoaded, savedInstanceName, savedPublicUrl])

  const identityDirty =
    instanceName.trim() !== savedInstanceName ||
    publicUrl.trim() !== savedPublicUrl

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

  const setWarningsEnabled = (checked: boolean) => {
    void settingsQuery.updateSettings
      .mutateAsync({
        values: { failureWebhookWarnings: checked ? "true" : "false" },
        label: "Warning alerts",
      })
      .catch(() => {
        // toast in hook
      })
  }

  const saveIdentity = async () => {
    await settingsQuery.updateSettings.mutateAsync({
      values: {
        instanceName: instanceName.trim(),
        publicUrl: publicUrl.trim(),
      },
      label: "Notification details",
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
              <CardTitle>Main webhook</CardTitle>
              <CardDescription>
                The main place alerts go. Notify Discord, Telegram, Uptime Kuma,
                ntfy, Slack, or any HTTP endpoint when a backup fails.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <FailureWebhookSettings settings={settingsQuery} />
              <div className="flex items-start justify-between gap-4 border-t pt-4">
                <div>
                  <Label htmlFor="failureWebhookWarnings">
                    Send warnings to the main webhook
                  </Label>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Also send <code className="text-xs">backup.warning</code> when
                    a backup succeeds but its log has warnings. Off by default;
                    channels can choose this event separately.
                  </p>
                </div>
                <Switch
                  id="failureWebhookWarnings"
                  className="mt-1"
                  checked={failureWebhookWarnings}
                  onCheckedChange={setWarningsEnabled}
                  disabled={settingsQuery.updateSettings.isPending}
                />
              </div>
              <div className="flex items-start justify-between gap-4 border-t pt-4">
                <div>
                  <Label htmlFor="overdueAlertsEnabled">
                    Alert when a backup is overdue
                  </Label>
                  <p className="mt-1.5 text-xs text-muted-foreground">
                    Sends one{" "}
                    <code className="text-xs">backup.overdue</code> alert to the
                    main webhook and to channels set to receive it when a
                    scheduled backup has not succeeded within its expected
                    interval plus 2 hours, or one run seems stuck. Saved
                    immediately; does nothing without any alert target.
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

          <Card id="more-channels" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>More channels</CardTitle>
              <CardDescription>
                Email (SMTP) or extra webhooks, each with its own events.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <NotificationChannelsSettings />
            </CardContent>
          </Card>

          <Card id="success-ping" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>Success ping</CardTitle>
              <CardDescription>
                Healthchecks.io-style ping (or any URL) when a backup succeeds.
                Independent of the failure webhook. A backup can also have its
                own ping URL in the backup form.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <SuccessPingSettings settings={settingsQuery} />
            </CardContent>
          </Card>

          <Card id="alert-links" className="w-full scroll-mt-24">
            <CardHeader>
              <CardTitle>Name and links in alerts</CardTitle>
              <CardDescription>
                Used in messages, email and links to the run page.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <Label htmlFor="instanceNameInput">Instance name</Label>
                <Input
                  id="instanceNameInput"
                  className="mt-2"
                  value={instanceName}
                  onChange={(e) => setInstanceName(e.target.value)}
                  placeholder="LazyBackup"
                />
              </div>
              <div>
                <Label htmlFor="publicUrlInput">Public URL</Label>
                <Input
                  id="publicUrlInput"
                  className="mt-2"
                  value={publicUrl}
                  onChange={(e) => setPublicUrl(e.target.value)}
                  placeholder="https://backup.example.com"
                />
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Only scheme and host (no path), e.g. https://backup.example.com.
                  Used to build links to runs and backups. When empty the
                  AUTH_PUBLIC_URL environment variable is used; without either,
                  alerts have no link.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <LoadingButton
                  type="button"
                  onClick={() => void saveIdentity().catch(() => {})}
                  isLoading={settingsQuery.updateSettings.isPending}
                >
                  Save details
                </LoadingButton>
                {identityDirty ? (
                  <span className="text-xs text-muted-foreground">Unsaved changes</span>
                ) : null}
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}
