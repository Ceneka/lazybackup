"use client"

import { NativeSelect } from "@/components/ui/select"
import { LoadingButton } from "@/components/ui/loading-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { ConfirmActionDialog } from "@/components/settings/confirm-action-dialog"
import {
  WEBHOOK_PRESETS,
  WEBHOOK_TAG_KEYS,
  type WebhookHttpMethod,
  type WebhookPreset,
} from "@/lib/notify/presets"
import { useSettings } from "@/lib/hooks/useSettings"
import { cn } from "@/lib/utils"
import { useEffect, useState } from "react"
import { toast } from "sonner"

type Props = {
  settings: ReturnType<typeof useSettings>
}

export function FailureWebhookSettings({ settings }: Props) {
  const savedUrl = settings.settings.failureWebhookUrl || ""
  const savedMethod = (() => {
    const m = (settings.settings.failureWebhookMethod || "POST").toUpperCase()
    return (m === "GET" || m === "PUT" ? m : "POST") as WebhookHttpMethod
  })()
  const savedHeaders = settings.settings.failureWebhookHeaders || ""
  const savedBody = settings.settings.failureWebhookBody || ""

  const [url, setUrl] = useState(savedUrl)
  const [method, setMethod] = useState<WebhookHttpMethod>(savedMethod)
  const [headers, setHeaders] = useState(savedHeaders)
  const [body, setBody] = useState(savedBody)
  const [activePreset, setActivePreset] = useState<WebhookPreset | null>(null)
  const [confirmReplace, setConfirmReplace] = useState(false)
  const [testLoading, setTestLoading] = useState(false)

  useEffect(() => {
    setUrl(savedUrl)
    setMethod(savedMethod)
    setHeaders(savedHeaders)
    setBody(savedBody)
  }, [savedUrl, savedMethod, savedHeaders, savedBody])

  const dirty =
    url.trim() !== savedUrl ||
    method !== savedMethod ||
    headers !== savedHeaders ||
    body !== savedBody
  const hasExistingConfig = Boolean(savedUrl || savedHeaders || savedBody)

  const applyPreset = (preset: WebhookPreset) => {
    setUrl(preset.url)
    setMethod(preset.method)
    setHeaders(preset.headers)
    setBody(preset.body)
    setActivePreset(preset)
  }

  const save = async () => {
    await settings.updateSettings.mutateAsync({
      values: {
        failureWebhookUrl: url.trim(),
        failureWebhookMethod: method,
        failureWebhookHeaders: headers,
        failureWebhookBody: body,
      },
      label: "Failure webhook",
    })
    setActivePreset(null)
  }

  const requestSave = () => {
    if (hasExistingConfig && dirty) {
      setConfirmReplace(true)
      return
    }
    void save().catch(() => {
      // toast in hook
    })
  }

  const handleTest = async () => {
    setTestLoading(true)
    try {
      const response = await fetch("/api/settings/webhook-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: url.trim() || undefined,
          method,
          headers,
          body,
        }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(data.error || "Failed to send test notification")
      }
      toast.success("Test notification sent")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to send test notification")
    } finally {
      setTestLoading(false)
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Use <code className="text-xs">{"{{tags}}"}</code> in the URL, headers, or body.
        Empty URL disables this webhook (channels still send). Changes are not saved until you click{" "}
        <strong>Save webhook settings</strong>.
      </p>

      <div className="space-y-2">
        <div className="flex flex-wrap gap-2">
          {WEBHOOK_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              title={preset.description}
              aria-pressed={activePreset?.id === preset.id}
              onClick={() => applyPreset(preset)}
              className={cn(
                "h-7 rounded-md border bg-background px-2.5 text-xs font-medium outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 max-md:h-9 max-md:px-3",
                activePreset?.id === preset.id && "border-primary bg-primary/10"
              )}
            >
              {preset.name}
            </button>
          ))}
        </div>
        {activePreset ? (
          <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs">
            <p className="font-medium text-foreground">{activePreset.name}</p>
            <p className="mt-0.5 text-muted-foreground">{activePreset.description}</p>
            <p className="mt-1 text-muted-foreground">
              Filled into the form only — review the placeholders and click Save
              to apply.
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Presets only fill this form; nothing is saved until you click Save.
          </p>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-[7rem_1fr]">
        <div>
          <Label htmlFor="failureWebhookMethod">Method</Label>
          <NativeSelect
            id="failureWebhookMethod"
            value={method}
            onChange={(e) => setMethod(e.target.value as WebhookHttpMethod)}
            className="mt-2"
          >
            <option value="POST">POST</option>
            <option value="GET">GET</option>
            <option value="PUT">PUT</option>
          </NativeSelect>
        </div>
        <div>
          <Label htmlFor="failureWebhookUrlInput">URL</Label>
          <Input
            id="failureWebhookUrlInput"
            type="text"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://hooks.example.com/… or Kuma push URL"
            className="mt-2"
          />
        </div>
      </div>

      <div>
        <Label htmlFor="failureWebhookHeaders">Headers</Label>
        <Textarea
          id="failureWebhookHeaders"
          value={headers}
          onChange={(e) => setHeaders(e.target.value)}
          placeholder={"Content-Type: application/json\nAuthorization: Bearer …"}
          className="mt-2 min-h-[88px] font-mono text-xs"
        />
        <p className="mt-1.5 text-xs text-muted-foreground">
          One <code>Name: value</code> per line, or a JSON object. Tags work in values.
        </p>
      </div>

      <div>
        <Label htmlFor="failureWebhookBody">Body template</Label>
        <Textarea
          id="failureWebhookBody"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder='Leave empty for default JSON, or e.g. {"content":"{{backupName}}: {{errorMessage}}"}'
          className="mt-2 min-h-[120px] font-mono text-xs"
          disabled={method === "GET"}
        />
        <p className="mt-1.5 text-xs text-muted-foreground">
          {method === "GET"
            ? "GET requests have no body — put tags in the URL query string instead."
            : "Empty body sends the default backup.failed / backup.overdue / backup.verify_failed / backup.restore_test_failed / instance.startup_failed JSON. HTTPS required (http allowed for localhost/LAN)."}
        </p>
      </div>

      <div className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">Available tags</p>
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 font-mono">
          {WEBHOOK_TAG_KEYS.map((t) => (
            <span key={t}>{`{{${t}}}`}</span>
          ))}
        </p>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <LoadingButton
          type="button"
          onClick={requestSave}
          isLoading={settings.updateSettings.isPending}
          loadingText="Saving…"
          disabled={!dirty}
        >
          Save webhook settings
        </LoadingButton>
        <LoadingButton
          type="button"
          variant="outline"
          onClick={() => void handleTest()}
          isLoading={testLoading}
          loadingText="Sending…"
          disabled={!url.trim()}
        >
          Send test notification
        </LoadingButton>
        {dirty ? (
          <span className="text-xs text-muted-foreground">Unsaved changes</span>
        ) : (
          <span className="text-xs text-muted-foreground">Saved</span>
        )}
      </div>

      <ConfirmActionDialog
        open={confirmReplace}
        onOpenChange={setConfirmReplace}
        hideTrigger
        title="Replace the current failure webhook?"
        description={
          <>
            The saved webhook at{" "}
            <code className="break-all">{savedUrl || "an existing configuration"}</code>{" "}
            will be replaced with the values currently in this form.
          </>
        }
        confirmLabel="Replace webhook"
        pendingLabel="Saving…"
        onConfirm={save}
      />
    </div>
  )
}
