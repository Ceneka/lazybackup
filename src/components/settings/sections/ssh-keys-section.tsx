"use client"

import Link from "next/link"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import {
  ChevronDownIcon,
  ClipboardIcon,
  KeyIcon,
  PlusIcon,
  TrashIcon,
} from "lucide-react"
import { SSHKeyBootstrap } from "@/components/ssh-key-bootstrap"
import { copyText } from "@/components/settings/copy-button"
import { SettingsLoadError } from "@/components/settings/settings-state"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { DeleteConfirmationDialog } from "@/components/ui/delete-confirmation-dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { QueryState } from "@/components/ui/query-state"
import { Textarea } from "@/components/ui/textarea"
import { useSettings } from "@/lib/hooks/useSettings"
import {
  SSHKey,
  SystemSSHKey,
  fetchSSHKeyInstallCommand,
  useSSHKeys,
} from "@/lib/hooks/useSSHKeys"
import { cn } from "@/lib/utils"

export function SshKeysSection() {
  const keysQuery = useSSHKeys()
  const settingsQuery = useSettings()

  const [newKeyName, setNewKeyName] = useState("")
  const [newKeyContent, setNewKeyContent] = useState("")
  const [keyContentError, setKeyContentError] = useState<string | null>(null)
  const [addFormOpen, setAddFormOpen] = useState(false)
  const [shownInstall, setShownInstall] = useState<{
    id: string
    command: string
  } | null>(null)
  const [loadingInstallId, setLoadingInstallId] = useState<string | null>(null)

  const [localDefaultSshKeyPath, setLocalDefaultSshKeyPath] = useState("")
  const [localSshKeepAliveInterval, setLocalSshKeepAliveInterval] =
    useState("")

  const settingsReady = settingsQuery.hasLoaded
  const savedDefaultSshKeyPath = settingsQuery.settings.defaultSshKeyPath || ""
  const savedSshKeepAliveInterval =
    settingsQuery.settings.sshKeepAliveInterval || "60"

  useEffect(() => {
    if (!settingsQuery.hasLoaded) return
    setLocalDefaultSshKeyPath(savedDefaultSshKeyPath)
    setLocalSshKeepAliveInterval(savedSshKeepAliveInterval)
  }, [
    settingsQuery.hasLoaded,
    savedDefaultSshKeyPath,
    savedSshKeepAliveInterval,
  ])

  const sshDirty =
    localDefaultSshKeyPath.trim() !== savedDefaultSshKeyPath ||
    localSshKeepAliveInterval.trim() !== savedSshKeepAliveInterval

  const handleSaveSshDefaults = async () => {
    const keepAlive = localSshKeepAliveInterval.trim()
    if (keepAlive && !/^\d+$/.test(keepAlive)) {
      toast.error("SSH keep-alive interval must be a whole number of seconds")
      return
    }
    const values: Record<string, string> = {}
    if (localDefaultSshKeyPath.trim() !== savedDefaultSshKeyPath) {
      values.defaultSshKeyPath = localDefaultSshKeyPath.trim()
    }
    if (keepAlive !== savedSshKeepAliveInterval) {
      values.sshKeepAliveInterval = keepAlive
    }
    try {
      await settingsQuery.updateSettings.mutateAsync({
        values,
        label: "SSH settings",
      })
    } catch {
      // toast in hook
    }
  }

  const handleAddKey = async () => {
    const name = newKeyName.trim()
    const content = newKeyContent.trim()

    if (!name) {
      toast.error("Key name is required")
      return
    }
    if (!content) {
      setKeyContentError(
        "Paste the private key content — a name alone can’t authenticate anything."
      )
      return
    }
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(content)) {
      setKeyContentError(
        "That doesn’t look like a private key. Paste an OpenSSH/PEM key starting with “-----BEGIN … PRIVATE KEY-----”."
      )
      return
    }
    setKeyContentError(null)

    try {
      await keysQuery.addKey.mutateAsync({
        name,
        privateKeyContent: content,
      })

      // Reset form
      setNewKeyName("")
      setNewKeyContent("")
    } catch {
      // Error handling is done in the mutation
    }
  }

  const handleDeleteKey = async (id: string) => {
    await keysQuery.deleteKey.mutateAsync(id)
  }

  const handleCopyInstallCommand = async (id: string) => {
    try {
      const { installCommand } = await fetchSSHKeyInstallCommand(id)
      await copyText(installCommand, "Install command")
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to copy install command"
      )
    }
  }

  const toggleInstallCommand = async (id: string) => {
    if (shownInstall?.id === id) {
      setShownInstall(null)
      return
    }
    setLoadingInstallId(id)
    try {
      const { installCommand } = await fetchSSHKeyInstallCommand(id)
      setShownInstall({ id, command: installCommand })
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to load install command"
      )
    } finally {
      setLoadingInstallId(null)
    }
  }

  const handleAddSystemKey = async (systemKey: {
    name: string
    privateKeyPath: string
  }) => {
    try {
      await keysQuery.addKey.mutateAsync({
        name: systemKey.name,
        privateKeyPath: systemKey.privateKeyPath,
      })
    } catch {
      // Error handling is done in the mutation
    }
  }

  const storedKeysQuery = {
    data: keysQuery.hasData ? keysQuery.keys : undefined,
    isLoading: keysQuery.isLoading,
    isFetching: keysQuery.isFetching,
    isError: keysQuery.isError,
    error: keysQuery.error,
    refetch: keysQuery.refetch,
  }
  const systemKeysQuery = {
    data: keysQuery.hasData ? keysQuery.systemKeys : undefined,
    isLoading: keysQuery.isLoading,
    isFetching: keysQuery.isFetching,
    isError: keysQuery.isError,
    error: keysQuery.error,
    refetch: keysQuery.refetch,
  }

  return (
    <div className="space-y-6">
      <SSHKeyBootstrap />

      <Card id="ssh-keys" className="w-full scroll-mt-24">
        <CardHeader>
          <CardTitle>Stored keys</CardTitle>
          <CardDescription>
            SSH keys saved in the application database.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <QueryState
            query={storedKeysQuery}
            dataLabel="SSH keys"
            errorIcon={<KeyIcon className="size-8 text-destructive" />}
            emptyIcon={<KeyIcon className="size-8 text-muted-foreground" />}
            emptyMessage="No SSH keys stored in the database"
            emptyDescription="Add a private key below, or generate one with LazyBackup."
            isDataEmpty={(data) => !data?.length}
          >
            <div className="divide-y">
              {keysQuery.keys.map((key: SSHKey) => {
                const servers = key.usedByServers ?? []
                const gitReposUsed = key.usedByGitRepos ?? []
                const inUse =
                  key.inUse ?? (servers.length > 0 || gitReposUsed.length > 0)
                const hasMaterial = Boolean(
                  key.privateKeyPath ||
                    key.hasPrivateKeyContent ||
                    key.privateKeyContent
                )
                const usageText = [
                  servers.map((server) => server.name).join(", "),
                  gitReposUsed.map((repo) => repo.name).join(", "),
                ]
                  .filter(Boolean)
                  .join(", ")

                return (
                  <div key={key.id} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="break-words text-sm font-medium">{key.name}</p>
                        {!inUse ? (
                          key.provisional ? (
                            <Badge
                              variant="warning"
                              className="shrink-0"
                              title="Created from a server or Git form. Removed automatically 24 h after creation unless a server or Git repository uses it."
                            >
                              Unused · auto-removed
                            </Badge>
                          ) : (
                            <Badge
                              variant="muted"
                              className="shrink-0"
                              title="Not used by any server or Git repository. You can delete it."
                            >
                              Unused
                            </Badge>
                          )
                        ) : null}
                      </div>
                      {!hasMaterial ? (
                        <p className="mt-0.5 text-xs text-amber-700 dark:text-amber-400">
                          No key material — delete this entry and add the key
                          again
                        </p>
                      ) : (
                        <p className="mt-0.5 break-all text-xs text-muted-foreground">
                          {key.privateKeyPath
                            ? `Path: ${key.privateKeyPath}`
                            : "Stored in database"}
                        </p>
                      )}
                      {servers.length > 0 && (
                        <p className="mt-1 break-words text-xs text-muted-foreground">
                          Used by servers:{" "}
                          {servers.map((server, i) => (
                            <span key={server.id}>
                              {i > 0 ? ", " : ""}
                              <Link
                                href={`/servers/${server.id}`}
                                className="underline underline-offset-2 hover:text-foreground"
                              >
                                {server.name}
                              </Link>
                            </span>
                          ))}
                        </p>
                      )}
                      {gitReposUsed.length > 0 && (
                        <p className="mt-1 break-words text-xs text-muted-foreground">
                          Used by Git repositories:{" "}
                          {gitReposUsed.map((repo, i) => (
                            <span key={repo.id}>
                              {i > 0 ? ", " : ""}
                              <Link
                                href={`/git-repos/${repo.id}`}
                                className="underline underline-offset-2 hover:text-foreground"
                              >
                                {repo.name}
                              </Link>
                            </span>
                          ))}
                        </p>
                      )}
                    </div>
                    <div className="-my-1 -mr-1 flex shrink-0 items-center text-muted-foreground">
                      {hasMaterial && (
                        <Button
                          variant="ghost"
                          size="sm"
                          title={
                            shownInstall?.id === key.id
                              ? "Hide install command"
                              : "Show install command"
                          }
                          aria-label={`Show install command for ${key.name}`}
                          aria-expanded={shownInstall?.id === key.id}
                          disabled={loadingInstallId === key.id}
                          onClick={() => void toggleInstallCommand(key.id)}
                        >
                          <ClipboardIcon className="h-4 w-4" />
                          {loadingInstallId === key.id
                            ? "Loading…"
                            : shownInstall?.id === key.id
                              ? "Hide command"
                              : "Install command"}
                        </Button>
                      )}
                      {inUse ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled
                          title={`Used by ${usageText} — reassign before deleting`}
                        >
                          <TrashIcon className="h-4 w-4" />
                          <span className="sr-only">
                            Delete {key.name} (in use)
                          </span>
                        </Button>
                      ) : (
                        <DeleteConfirmationDialog
                          title={`Delete SSH key “${key.name}”?`}
                          description="This removes the key from LazyBackup. Host authorized_keys are not changed."
                          onConfirm={async () => {
                            await handleDeleteKey(key.id)
                          }}
                          triggerButtonClassName="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                        >
                          <Button
                            variant="ghost"
                            size="icon"
                            title={`Delete ${key.name}`}
                            disabled={keysQuery.deleteKey.isPending}
                          >
                            <TrashIcon className="h-4 w-4" />
                            <span className="sr-only">Delete {key.name}</span>
                          </Button>
                        </DeleteConfirmationDialog>
                      )}
                    </div>
                  </div>
                  {shownInstall?.id === key.id ? (
                    <div className="mt-2 space-y-1.5">
                      <textarea
                        readOnly
                        rows={2}
                        spellCheck={false}
                        autoCorrect="off"
                        autoCapitalize="off"
                        value={shownInstall.command}
                        onFocus={(e) => e.currentTarget.select()}
                        onClick={(e) => e.currentTarget.select()}
                        aria-label={`Install command for ${key.name}`}
                        className="w-full resize-none rounded-md border bg-background p-2 font-mono text-xs leading-relaxed select-all"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void handleCopyInstallCommand(key.id)}
                      >
                        <ClipboardIcon className="h-3.5 w-3.5" />
                        Copy
                      </Button>
                    </div>
                  ) : null}
                  </div>
                )
              })}
            </div>
          </QueryState>

          {keysQuery.hasData ? (
            <div className="mt-4 border-t pt-4">
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                aria-expanded={addFormOpen}
                aria-controls="add-ssh-key-form"
                onClick={() => setAddFormOpen((open) => !open)}
              >
                <PlusIcon className="h-4 w-4" />
                Add existing key
                <ChevronDownIcon
                  className={cn(
                    "h-4 w-4 transition-transform",
                    addFormOpen && "rotate-180"
                  )}
                  aria-hidden
                />
              </Button>
              {addFormOpen ? (
                <div id="add-ssh-key-form" className="mt-4 space-y-4">
                  <div className="grid w-full gap-2">
                    <Label htmlFor="new-key-name">Key name</Label>
                    <Input
                      id="new-key-name"
                      value={newKeyName}
                      onChange={(e) => setNewKeyName(e.target.value)}
                      placeholder="My SSH Key"
                    />
                  </div>
                  <div className="grid w-full gap-2">
                    <Label htmlFor="new-key-content">
                      Private key content
                    </Label>
                    <Textarea
                      id="new-key-content"
                      value={newKeyContent}
                      onChange={(e) => {
                        setNewKeyContent(e.target.value)
                        setKeyContentError(null)
                      }}
                      placeholder="Paste your private key content here (required)"
                      className="min-h-[100px] font-mono text-xs md:text-xs"
                      aria-invalid={Boolean(keyContentError) || undefined}
                      aria-describedby="new-key-content-help"
                    />
                    <p
                      id="new-key-content-help"
                      className="text-xs text-muted-foreground"
                    >
                      Required. Paste the full private key, including the
                      BEGIN/END lines. A name alone creates an unusable key.
                    </p>
                    {keyContentError ? (
                      <p role="alert" className="text-xs text-destructive">
                        {keyContentError}
                      </p>
                    ) : null}
                  </div>
                  <LoadingButton
                    className="w-full sm:w-auto"
                    onClick={() => void handleAddKey()}
                    isLoading={keysQuery.addKey.isPending}
                    loadingText="Adding..."
                    disabled={!newKeyName.trim() || !newKeyContent.trim()}
                  >
                    <PlusIcon className="h-4 w-4" />
                    Add SSH Key
                  </LoadingButton>
                </div>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card className="w-full">
        <CardHeader>
          <CardTitle>Keys found on this host</CardTitle>
          <CardDescription>
            SSH keys found on your system that can be used with LazyBackup.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <QueryState
            query={systemKeysQuery}
            dataLabel="system SSH keys"
            errorIcon={<KeyIcon className="size-8 text-destructive" />}
            emptyIcon={<KeyIcon className="size-8 text-muted-foreground" />}
            emptyMessage="No SSH keys found on your system"
            isDataEmpty={(data) => !data?.length}
          >
            <div className="divide-y">
              {keysQuery.systemKeys.map((key: SystemSSHKey) => (
                <div
                  key={key.privateKeyPath}
                  className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-medium">{key.name}</p>
                    <p className="break-all text-xs text-muted-foreground">
                      {key.privateKeyPath}
                    </p>
                  </div>
                  <LoadingButton
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => handleAddSystemKey(key)}
                    isLoading={keysQuery.addKey.isPending}
                    aria-label={`Add ${key.name} to stored keys`}
                  >
                    <PlusIcon className="h-4 w-4" />
                    Add
                  </LoadingButton>
                </div>
              ))}
            </div>
          </QueryState>
        </CardContent>
      </Card>

      <Card id="ssh-defaults" className="w-full scroll-mt-24">
        <CardHeader>
          <CardTitle>SSH defaults</CardTitle>
          <CardDescription>
            Default key location and keep-alive for SSH connections.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!settingsReady ? (
            <div className="space-y-3">
              <SettingsLoadError settingsQuery={settingsQuery} />
              {!settingsQuery.isError ? (
                <p className="text-sm text-muted-foreground">
                  Loading settings…
                </p>
              ) : null}
            </div>
          ) : (
            <>
              <div>
                <Label htmlFor="defaultSshKeyPath">Default SSH key path</Label>
                <Input
                  id="defaultSshKeyPath"
                  value={localDefaultSshKeyPath}
                  onChange={(e) => setLocalDefaultSshKeyPath(e.target.value)}
                  placeholder="~/.ssh/id_rsa"
                  className="mt-2"
                />
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Fallback path to look for SSH keys on this host.
                </p>
              </div>

              <div>
                <Label htmlFor="sshKeepAliveInterval">
                  SSH keep-alive interval (seconds)
                </Label>
                <Input
                  id="sshKeepAliveInterval"
                  type="number"
                  min={1}
                  value={localSshKeepAliveInterval}
                  onChange={(e) =>
                    setLocalSshKeepAliveInterval(e.target.value)
                  }
                  placeholder="60"
                  className="mt-2 sm:w-32"
                />
                <p className="mt-1.5 text-xs text-muted-foreground">
                  Send a keep-alive packet at this interval to prevent
                  connection timeouts.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <LoadingButton
                  type="button"
                  onClick={() => void handleSaveSshDefaults()}
                  isLoading={settingsQuery.updateSettings.isPending}
                  loadingText="Saving…"
                  disabled={!sshDirty}
                >
                  Save changes
                </LoadingButton>
                <span className="text-xs text-muted-foreground">
                  {sshDirty ? "Unsaved changes" : "All changes saved"}
                </span>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
