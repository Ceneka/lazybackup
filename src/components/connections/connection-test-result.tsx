"use client"

import { Button } from "@/components/ui/button"
import { RestrictedShellHelp } from "@/components/restricted-shell-help"
import { copyToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"
import {
  CheckCircle2Icon,
  ClipboardIcon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react"
import { useState, type ReactNode } from "react"
import { toast } from "sonner"

export type ConnectionTestOutcome = {
  success: boolean
  /** Detail from the API — shown once and copied by "Copy error". */
  message?: string
  /** Epoch milliseconds; rendered as a local time after the test finishes. */
  testedAt?: number
  /** What was tested, e.g. "Current form values · root@example.com:22". */
  testedLabel?: string
}

const toneClass = {
  ok: "text-emerald-600 dark:text-emerald-400",
  warn: "text-amber-600 dark:text-amber-400",
  bad: "text-destructive",
  muted: "text-muted-foreground",
} as const

type Tone = keyof typeof toneClass

/**
 * Persistent "last test" panel shared by server/S3/Git detail pages and forms.
 * Success and failure look the same everywhere, the result stays on screen,
 * and a failure can be copied without retyping it.
 */
export function ConnectionTestResultPanel({
  result,
  title,
  details,
  warning,
  showMessage = true,
  onRetry,
  retrying = false,
  className,
}: {
  result: ConnectionTestOutcome
  /** Override the default "Connection OK" / "Connection failed". */
  title?: string
  /** Extra rows rendered under the message (transport, Docker, refs…). */
  details?: ReactNode
  /** Extra caveat such as the password-auth warning. */
  warning?: ReactNode
  /** Hide the API message on success when `details` already covers it. */
  showMessage?: boolean
  onRetry?: () => void
  retrying?: boolean
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const heading =
    title ?? (result.success ? "Connection OK" : "Connection failed")
  const message = showMessage ? result.message : undefined
  const copyText = !result.success
    ? [heading, result.message].filter(Boolean).join("\n")
    : undefined

  async function handleCopy() {
    if (!copyText) return
    const ok = await copyToClipboard(copyText)
    if (ok) {
      setCopied(true)
      toast.success("Error copied")
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error("Could not copy — select the text and copy manually")
    }
  }

  return (
    <div className={cn("space-y-3", className)}>
      <div
        role={result.success ? "status" : "alert"}
        aria-live="polite"
        className={cn(
          "rounded-lg border p-3 text-sm",
          result.success
            ? "border-emerald-500/40 bg-emerald-500/10"
            : "border-destructive/40 bg-destructive/10"
        )}
      >
        <div className="flex items-start gap-2.5">
          {result.success ? (
            <CheckCircle2Icon
              className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden
            />
          ) : (
            <XCircleIcon
              className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
              aria-hidden
            />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <p
              className={cn(
                "font-medium",
                result.success
                  ? "text-emerald-800 dark:text-emerald-200"
                  : "text-destructive"
              )}
            >
              {heading}
            </p>
            {result.testedLabel || result.testedAt ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {result.testedLabel}
                {result.testedLabel && result.testedAt ? " · " : null}
                {result.testedAt
                  ? `tested ${new Date(result.testedAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}`
                  : null}
              </p>
            ) : null}
            {message ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">{message}</p>
            ) : null}
            <RestrictedShellHelp message={result.message} />
            {details}
            {copyText || onRetry ? (
              <div className="flex flex-wrap items-center gap-2 pt-2">
                {copyText ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy()}
                  >
                    <ClipboardIcon aria-hidden />
                    {copied ? "Copied" : "Copy error"}
                  </Button>
                ) : null}
                {onRetry ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={retrying}
                    onClick={onRetry}
                  >
                    <RefreshCwIcon
                      className={cn(retrying && "animate-spin")}
                      aria-hidden
                    />
                    {retrying ? "Testing…" : "Test again"}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {warning}
    </div>
  )
}

export function ConnectionTestDetail({
  label,
  value,
  tone = "muted",
}: {
  label: string
  value: ReactNode
  tone?: Tone
}) {
  return (
    <p className="text-sm">
      <span className="font-medium text-foreground">{label}: </span>
      <span className={toneClass[tone]}>{value}</span>
    </p>
  )
}

/** Transport + Docker rows shared by the server create/edit/test screens. */
export function ServerTransportDetails({
  result,
}: {
  result: {
    rsyncAvailable: boolean
    scpAvailable: boolean
    dockerAvailable?: boolean
    sqliteAvailable?: boolean
  }
}) {
  return (
    <div className="space-y-1 pt-1">
      <ConnectionTestDetail
        label="rsync on remote"
        tone={result.rsyncAvailable ? "ok" : "muted"}
        value={
          result.rsyncAvailable
            ? "present — backups will use this"
            : "not found"
        }
      />
      <ConnectionTestDetail
        label="SCP on this host"
        tone={
          result.scpAvailable ? (result.rsyncAvailable ? "muted" : "warn") : "muted"
        }
        value={
          result.scpAvailable
            ? result.rsyncAvailable
              ? "available (not used while rsync is present)"
              : "present — backups will use this (rsync unavailable)"
            : "not found"
        }
      />
      <ConnectionTestDetail
        label="Docker on remote"
        tone={result.dockerAvailable ? "ok" : "warn"}
        value={
          result.dockerAvailable
            ? "present — volume backups available"
            : "not found — volume backups unavailable"
        }
      />
      <ConnectionTestDetail
        label="sqlite3 on remote"
        tone={result.sqliteAvailable ? "ok" : "muted"}
        value={
          result.sqliteAvailable
            ? "present — consistent SQLite backups available"
            : "not found — SQLite backups need sqlite3 or python3"
        }
      />
    </div>
  )
}
