"use client"

import { Badge } from "@/components/ui/badge"
import { Alert } from "@/components/ui/alert"
import { LoadingButton } from "@/components/ui/loading-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  NOTIFICATION_EVENT_LABELS,
  NOTIFICATION_EVENT_TYPES,
  type NotificationEventType,
} from "@/lib/notify/events"
import {
  useNotificationChannels,
  type NotificationChannel,
} from "@/lib/hooks/useNotificationChannels"
import { useState } from "react"

type Draft = {
  id: string | null
  name: string
  type: "webhook" | "email"
  enabled: boolean
  events: NotificationEventType[]
  webhook: { url: string; method: "GET" | "POST" | "PUT"; headersRaw: string; bodyTemplate: string }
  email: { host: string; port: string; tls: "none" | "starttls" | "implicit"; user: string; password: string; from: string; to: string }
  hasPassword: boolean
}

const DEFAULT_EVENTS: NotificationEventType[] = [
  "backup.failed",
  "backup.overdue",
  "backup.verify_failed",
  "backup.restore_test_failed",
  "backup.containers_not_started",
  "restore.failed",
  "instance.startup_failed",
]

function emptyDraft(): Draft {
  return {
    id: null,
    name: "",
    type: "webhook",
    enabled: true,
    events: [...DEFAULT_EVENTS],
    webhook: { url: "", method: "POST", headersRaw: "", bodyTemplate: "" },
    email: { host: "", port: "587", tls: "starttls", user: "", password: "", from: "", to: "" },
    hasPassword: false,
  }
}

function draftFromChannel(channel: NotificationChannel): Draft {
  const config = channel.config as Record<string, unknown>
  const to = Array.isArray(config.to) ? config.to.join("\n") : String(config.to ?? "")
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    enabled: channel.enabled,
    events: channel.events.filter((event): event is NotificationEventType =>
      (NOTIFICATION_EVENT_TYPES as readonly string[]).includes(event)
    ),
    webhook: {
      url: String(config.url ?? ""),
      method: (config.method === "GET" || config.method === "PUT" ? config.method : "POST") as "GET" | "POST" | "PUT",
      headersRaw: String(config.headersRaw ?? ""),
      bodyTemplate: String(config.bodyTemplate ?? ""),
    },
    email: {
      host: String(config.host ?? ""),
      port: String(config.port ?? "587"),
      tls: (config.tls === "none" || config.tls === "implicit" ? config.tls : "starttls") as "none" | "starttls" | "implicit",
      user: String(config.user ?? ""),
      password: "",
      from: String(config.from ?? ""),
      to,
    },
    hasPassword: channel.hasPassword,
  }
}

function draftToConfig(draft: Draft): Record<string, unknown> {
  if (draft.type === "webhook") return { ...draft.webhook }
  return {
    host: draft.email.host.trim(),
    port: Number(draft.email.port),
    tls: draft.email.tls,
    user: draft.email.user,
    password: draft.email.password,
    from: draft.email.from.trim(),
    to: draft.email.to
      .split(/[\n,]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  }
}

export function NotificationChannelsSettings() {
  const channels = useNotificationChannels()
  const [draft, setDraft] = useState<Draft | null>(null)

  if (channels.query.isLoading) {
    return <p className="text-sm text-muted-foreground">Loading channels…</p>
  }
  if (channels.query.isError) {
    return (
      <Alert variant="destructive">
        {channels.query.error instanceof Error
          ? channels.query.error.message
          : "Failed to load notification channels"}
      </Alert>
    )
  }
  const list = channels.query.data ?? []

  const save = async () => {
    if (!draft) return
    const config = draftToConfig(draft)
    if (draft.id) {
      await channels.update.mutateAsync({
        id: draft.id,
        body: { name: draft.name, enabled: draft.enabled, config, events: draft.events },
      })
    } else {
      await channels.create.mutateAsync({
        name: draft.name,
        type: draft.type,
        enabled: draft.enabled,
        config,
        events: draft.events,
      })
    }
    setDraft(null)
  }

  const sendTest = async () => {
    if (!draft) return
    await channels.test.mutateAsync({
      ...(draft.id ? { id: draft.id } : {}),
      type: draft.type,
      config: draftToConfig(draft),
    })
  }

  const toggleEvent = (event: NotificationEventType, checked: boolean) => {
    if (!draft) return
    setDraft({
      ...draft,
      events: checked
        ? NOTIFICATION_EVENT_TYPES.filter((item) => item === event || draft.events.includes(item))
        : draft.events.filter((item) => item !== event),
    })
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          Send alerts to more places: email or another webhook. Each channel
          chooses which events it gets.
        </p>
        {!draft ? (
          <LoadingButton type="button" variant="outline" onClick={() => setDraft(emptyDraft())}>
            Add channel
          </LoadingButton>
        ) : null}
      </div>

      {list.length === 0 && !draft ? (
        <p className="text-sm text-muted-foreground">No extra channels yet.</p>
      ) : null}

      {list.map((channel) => (
        <div key={channel.id} className="rounded-md border p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{channel.name}</span>
              <Badge variant="secondary">
                {channel.type === "email" ? "Email" : "Webhook"}
              </Badge>
              {!channel.enabled ? <Badge variant="outline">Off</Badge> : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <LoadingButton
                type="button"
                size="sm"
                variant="outline"
                isLoading={channels.test.isPending}
                onClick={() =>
                  void channels.test
                    .mutateAsync({
                      id: channel.id,
                      type: channel.type,
                      config: channel.config,
                    })
                    .catch(() => {})
                }
              >
                Send test
              </LoadingButton>
              <LoadingButton
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setDraft(draftFromChannel(channel))}
              >
                Edit
              </LoadingButton>
              <LoadingButton
                type="button"
                size="sm"
                variant="outline"
                isLoading={channels.remove.isPending}
                onClick={() => void channels.remove.mutateAsync(channel.id).catch(() => {})}
              >
                Delete
              </LoadingButton>
              <Switch
                aria-label={`Enable ${channel.name}`}
                checked={channel.enabled}
                onCheckedChange={(checked) =>
                  void channels.update
                    .mutateAsync({ id: channel.id, body: { enabled: checked } })
                    .catch(() => {})
                }
              />
            </div>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Events:{" "}
            {channel.events.length > 0
              ? channel.events.map((event) => NOTIFICATION_EVENT_LABELS[event as NotificationEventType] ?? event).join(", ")
              : "none"}
            {channel.lastSentAt ? ` · Last sent ${channel.lastSentAt}` : ""}
          </p>
          {channel.lastError ? (
            <Alert variant="destructive" className="mt-2">
              Last delivery failed: {channel.lastError}
            </Alert>
          ) : null}
        </div>
      ))}

      {draft ? (
        <div className="space-y-4 rounded-md border p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="channelName">Name</Label>
              <Input
                id="channelName"
                className="mt-2"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="e.g. Ops email"
              />
            </div>
            <div>
              <Label htmlFor="channelType">Type</Label>
              <NativeSelect
                id="channelType"
                className="mt-2"
                value={draft.type}
                disabled={Boolean(draft.id)}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    type: e.target.value as "webhook" | "email",
                  })
                }
              >
                <option value="webhook">Webhook</option>
                <option value="email">Email (SMTP)</option>
              </NativeSelect>
            </div>
          </div>

          <div>
            <Label>Events</Label>
            <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
              {NOTIFICATION_EVENT_TYPES.map((event) => (
                <label key={event} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.events.includes(event)}
                    onChange={(e) => toggleEvent(event, e.target.checked)}
                  />
                  {NOTIFICATION_EVENT_LABELS[event]}
                </label>
              ))}
            </div>
          </div>

          {draft.type === "webhook" ? (
            <div className="space-y-3">
              <div className="grid gap-4 sm:grid-cols-[7rem_1fr]">
                <div>
                  <Label htmlFor="channelWebhookMethod">Method</Label>
                  <NativeSelect
                    id="channelWebhookMethod"
                    className="mt-2"
                    value={draft.webhook.method}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        webhook: {
                          ...draft.webhook,
                          method: e.target.value as "GET" | "POST" | "PUT",
                        },
                      })
                    }
                  >
                    <option value="POST">POST</option>
                    <option value="GET">GET</option>
                    <option value="PUT">PUT</option>
                  </NativeSelect>
                </div>
                <div>
                  <Label htmlFor="channelWebhookUrl">URL</Label>
                  <Input
                    id="channelWebhookUrl"
                    className="mt-2"
                    value={draft.webhook.url}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        webhook: { ...draft.webhook, url: e.target.value },
                      })
                    }
                    placeholder="https://hooks.example.com/…"
                  />
                </div>
              </div>
              <div>
                <Label htmlFor="channelWebhookHeaders">Headers</Label>
                <Textarea
                  id="channelWebhookHeaders"
                  className="mt-2 min-h-[72px] font-mono text-xs"
                  value={draft.webhook.headersRaw}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      webhook: { ...draft.webhook, headersRaw: e.target.value },
                    })
                  }
                  placeholder="Content-Type: application/json"
                />
              </div>
              <div>
                <Label htmlFor="channelWebhookBody">Body template</Label>
                <Textarea
                  id="channelWebhookBody"
                  className="mt-2 min-h-[96px] font-mono text-xs"
                  value={draft.webhook.bodyTemplate}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      webhook: { ...draft.webhook, bodyTemplate: e.target.value },
                    })
                  }
                  placeholder="Leave empty for the default JSON event"
                  disabled={draft.webhook.method === "GET"}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid gap-4 sm:grid-cols-[1fr_7rem_11rem]">
                <div>
                  <Label htmlFor="channelSmtpHost">SMTP server</Label>
                  <Input
                    id="channelSmtpHost"
                    className="mt-2"
                    value={draft.email.host}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        email: { ...draft.email, host: e.target.value },
                      })
                    }
                    placeholder="smtp.example.com"
                  />
                </div>
                <div>
                  <Label htmlFor="channelSmtpPort">Port</Label>
                  <Input
                    id="channelSmtpPort"
                    className="mt-2"
                    value={draft.email.port}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        email: { ...draft.email, port: e.target.value },
                      })
                    }
                  />
                </div>
                <div>
                  <Label htmlFor="channelSmtpTls">Encryption</Label>
                  <NativeSelect
                    id="channelSmtpTls"
                    className="mt-2"
                    value={draft.email.tls}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        email: {
                          ...draft.email,
                          tls: e.target.value as "none" | "starttls" | "implicit",
                        },
                      })
                    }
                  >
                    <option value="starttls">STARTTLS</option>
                    <option value="implicit">TLS (implicit)</option>
                    <option value="none">None</option>
                  </NativeSelect>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <Label htmlFor="channelSmtpUser">User name (optional)</Label>
                  <Input
                    id="channelSmtpUser"
                    className="mt-2"
                    value={draft.email.user}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        email: { ...draft.email, user: e.target.value },
                      })
                    }
                  />
                </div>
                <div>
                  <Label htmlFor="channelSmtpPassword">Password (optional)</Label>
                  <Input
                    id="channelSmtpPassword"
                    type="password"
                    className="mt-2"
                    value={draft.email.password}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        email: { ...draft.email, password: e.target.value },
                      })
                    }
                    placeholder={
                      draft.hasPassword ? "Leave empty to keep saved password" : ""
                    }
                  />
                </div>
              </div>
              <div>
                <Label htmlFor="channelSmtpFrom">From</Label>
                <Input
                  id="channelSmtpFrom"
                  className="mt-2"
                  value={draft.email.from}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      email: { ...draft.email, from: e.target.value },
                    })
                  }
                  placeholder="LazyBackup <backup@example.com>"
                />
              </div>
              <div>
                <Label htmlFor="channelSmtpTo">To</Label>
                <Textarea
                  id="channelSmtpTo"
                  className="mt-2 min-h-[64px]"
                  value={draft.email.to}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      email: { ...draft.email, to: e.target.value },
                    })
                  }
                  placeholder="ops@example.com (one per line)"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                A LAN SMTP server works while ALLOW_LAN_WEBHOOKS is on (default).
                Link-local and metadata addresses are always refused.
              </p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <LoadingButton
              type="button"
              onClick={() => void save().catch(() => {})}
              isLoading={channels.create.isPending || channels.update.isPending}
            >
              Save channel
            </LoadingButton>
            <LoadingButton
              type="button"
              variant="outline"
              onClick={() => void sendTest().catch(() => {})}
              isLoading={channels.test.isPending}
            >
              Send test
            </LoadingButton>
            <LoadingButton
              type="button"
              variant="outline"
              onClick={() => setDraft(null)}
            >
              Cancel
            </LoadingButton>
          </div>
        </div>
      ) : null}
    </div>
  )
}
