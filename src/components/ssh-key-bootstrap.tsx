"use client"

import { Button } from "@/components/ui/button"
import { copyToClipboard } from "@/lib/clipboard"
import {
  GeneratedSSHKey,
  SSHKeyInstallCommand,
  fetchSSHKeyInstallCommand,
  isSystemKeyId,
} from "@/lib/hooks/useSSHKeys"
import { useQueryClient } from "@tanstack/react-query"
import { CheckIcon, ClipboardIcon, KeyRoundIcon, Loader2Icon, Trash2Icon } from "lucide-react"
import Link from "next/link"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

type Props = {
  /** Currently selected DB key id (not system:… paths). */
  selectedKeyId?: string
  /** Suggested name when generating (e.g. server name). */
  suggestedName?: string
  /** Called after a key is generated so the parent can select it. */
  onKeyGenerated?: (key: GeneratedSSHKey) => void
  /** Called after a key generated here is discarded so the parent can deselect it. */
  onKeyDiscarded?: (keyId: string) => void
  /**
   * `host` (default): shell command that appends the key to a server's
   * authorized_keys. `deploy-key`: show the public key to paste as a read-only
   * deploy key on a Git host (GitHub, GitLab, Gitea…).
   */
  target?: "host" | "deploy-key"
  /**
   * Created from a server/Git form: removed automatically 24 h after creation
   * unless a server or Git repository ends up using the key.
   */
  provisional?: boolean
}

async function generateSSHKey(
  name: string | undefined,
  provisional: boolean,
): Promise<GeneratedSSHKey> {
  const response = await fetch("/api/ssh-keys/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...(name ? { name } : {}),
      ...(provisional ? { provisional: true } : {}),
    }),
  })
  if (!response.ok) {
    const error = await response.json().catch(() => ({}))
    throw new Error(error.error || "Failed to generate SSH key")
  }
  return response.json()
}

export function SSHKeyBootstrap({
  selectedKeyId,
  suggestedName,
  onKeyGenerated,
  onKeyDiscarded,
  target = "host",
  provisional = false,
}: Props) {
  const deployKey = target === "deploy-key"
  const queryClient = useQueryClient()
  const [install, setInstall] = useState<SSHKeyInstallCommand | null>(null)
  const [loadingInstall, setLoadingInstall] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [copied, setCopied] = useState(false)
  const [showCommand, setShowCommand] = useState(false)
  /** Key created by this panel (only that one can be discarded from here). */
  const [generatedId, setGeneratedId] = useState<string | null>(null)
  const [discarding, setDiscarding] = useState(false)
  const commandRef = useRef<HTMLTextAreaElement>(null)

  const dbKeyId =
    selectedKeyId && !isSystemKeyId(selectedKeyId) ? selectedKeyId : undefined

  useEffect(() => {
    if (!dbKeyId) {
      setInstall(null)
      setShowCommand(false)
      return
    }

    // Keep showing the just-generated command for this key without refetching.
    if (install?.id === dbKeyId) {
      return
    }

    let cancelled = false
    setLoadingInstall(true)
    setShowCommand(false)
    fetchSSHKeyInstallCommand(dbKeyId)
      .then((data) => {
        if (!cancelled) setInstall(data)
      })
      .catch(() => {
        if (!cancelled) setInstall(null)
      })
      .finally(() => {
        if (!cancelled) setLoadingInstall(false)
      })

    return () => {
      cancelled = true
    }
    // Only refetch when the selected key changes; keep a freshly generated command in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbKeyId])

  const handleGenerate = async () => {
    const name = suggestedName?.trim()
      ? `LazyBackup · ${suggestedName.trim()}`
      : undefined
    setGenerating(true)
    try {
      const key = await generateSSHKey(name, provisional)
      setInstall({
        id: key.id,
        name: key.name,
        publicKey: key.publicKey,
        installCommand: key.installCommand,
      })
      setShowCommand(true)
      setGeneratedId(key.id)
      toast.success(
        deployKey
          ? "SSH key generated — add the public key as a deploy key"
          : "SSH key generated — paste the install command on the host",
      )
      queryClient.invalidateQueries({ queryKey: ["ssh-keys"] })
      onKeyGenerated?.(key)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to generate SSH key")
    } finally {
      setGenerating(false)
    }
  }

  const handleDiscard = async () => {
    if (!generatedId) return
    setDiscarding(true)
    try {
      const response = await fetch(`/api/ssh-keys/${generatedId}`, { method: "DELETE" })
      if (!response.ok) {
        const error = await response.json().catch(() => ({}))
        throw new Error(error.error || "Failed to delete SSH key")
      }
      const id = generatedId
      setGeneratedId(null)
      setInstall(null)
      setShowCommand(false)
      queryClient.invalidateQueries({ queryKey: ["ssh-keys"] })
      onKeyDiscarded?.(id)
      toast.success("Key discarded")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete SSH key")
    } finally {
      setDiscarding(false)
    }
  }

  const shownText = deployKey ? install?.publicKey : install?.installCommand

  const handleCopy = async () => {
    if (!shownText) return
    const copied = await copyToClipboard(shownText)
    if (copied) {
      setCopied(true)
      toast.success(deployKey ? "Public key copied" : "Install command copied")
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      setShowCommand(true)
      window.setTimeout(() => commandRef.current?.select(), 0)
      toast.error(
        deployKey
          ? "Could not copy — select the key and copy manually"
          : "Could not copy — select the command and copy manually",
      )
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-dashed border-border bg-muted/30 p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {deployKey ? "Add a deploy key" : "Authorize without sharing your key"}
          </p>
          <p className="text-xs text-muted-foreground">
            {deployKey ? (
              <>
                Create a dedicated key, then add its public key to the repository as a
                read-only deploy key (GitHub: Settings → Deploy keys; GitLab: Settings →
                Repository → Deploy keys).
              </>
            ) : (
              "Create a dedicated key, then paste the command on the host."
            )}{" "}
            A new key is saved immediately to{" "}
            <Link href="/settings?tab=ssh-keys" className="underline underline-offset-2">
              Settings → SSH keys
            </Link>{" "}
            {provisional
              ? "and removed automatically after 24 h if no server or Git repository uses it."
              : "even if you cancel this form."}
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="shrink-0 sm:self-start"
          disabled={generating}
          onClick={handleGenerate}
        >
          {generating ? (
            <>
              <Loader2Icon className="h-4 w-4 animate-spin" />
              Generating…
            </>
          ) : (
            <>
              <KeyRoundIcon className="h-4 w-4" />
              Create key
            </>
          )}
        </Button>
      </div>

      {loadingInstall && !install && (
        <p className="flex items-center text-xs text-muted-foreground">
          <Loader2Icon className="mr-2 h-3.5 w-3.5 animate-spin" />
          {deployKey ? "Loading public key…" : "Loading install command…"}
        </p>
      )}

      {install && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="text-left text-xs font-medium hover:underline"
              onClick={() => setShowCommand((open) => !open)}
              aria-expanded={showCommand}
            >
              {deployKey
                ? showCommand
                  ? "Hide public key"
                  : "Show public key"
                : showCommand
                  ? "Hide command"
                  : "Show command"}
            </button>
            <div className="flex items-center gap-2">
            {generatedId && install?.id === generatedId ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={discarding}
                onClick={handleDiscard}
                title="Delete this new key from Settings → SSH keys (created by mistake)"
              >
                {discarding ? (
                  <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2Icon className="h-3.5 w-3.5" />
                )}
                Discard key
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" onClick={handleCopy}>
              {copied ? (
                <>
                  <CheckIcon className="h-3.5 w-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <ClipboardIcon className="h-3.5 w-3.5" />
                  Copy
                </>
              )}
            </Button>
            </div>
          </div>
          {showCommand ? (
            <>
              <textarea
                ref={commandRef}
                readOnly
                rows={3}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                value={shownText ?? ""}
                onFocus={(e) => e.currentTarget.select()}
                onClick={(e) => e.currentTarget.select()}
                className="w-full resize-none rounded-md border bg-background p-2 font-mono text-xs leading-relaxed select-all"
                aria-label={deployKey ? "Public key for deploy key" : "Host install command"}
              />
              <p className="text-xs text-muted-foreground">
                Tap the {deployKey ? "key" : "command"} to select it, then copy — needed
                on HTTP/LAN where the copy button cannot use the clipboard.
              </p>
            </>
          ) : null}
        </div>
      )}
    </div>
  )
}
