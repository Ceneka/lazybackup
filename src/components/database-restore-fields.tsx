"use client"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { NativeSelect } from "@/components/ui/select"
import {
  databaseConnectionFormIssue,
  type DatabaseConnectionFormValues,
} from "@/lib/backup/database-restore-form"
import { applyContainerDbHintsToForm } from "@/lib/docker/db-hints-apply"
import {
  fetchContainerDbHints,
  useLocalDockerContainers,
  useServerDockerContainers,
} from "@/lib/hooks/useServers"
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  RefreshCwIcon,
} from "lucide-react"
import { useEffect, useState } from "react"

const LOCAL_HOST_VALUE = "local"

type DatabaseRestoreFieldsProps = {
  entryId: string
  engine: string
  targetHost: string
  databaseName: string
  hasSavedPassword: boolean
  backupId?: string | null
  form: DatabaseConnectionFormValues
  onFormChange: (next: DatabaseConnectionFormValues) => void
  expanded: boolean
  onExpandedChange: (open: boolean) => void
  disabled: boolean
  showCreateDatabase: boolean
  createDatabase: boolean
  onCreateDatabaseChange: (next: boolean) => void
}

export function DatabaseRestoreFields({
  entryId,
  engine,
  targetHost,
  databaseName,
  hasSavedPassword,
  backupId,
  form,
  onFormChange,
  expanded,
  onExpandedChange,
  disabled,
  showCreateDatabase,
  createDatabase,
  onCreateDatabaseChange,
}: DatabaseRestoreFieldsProps) {
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{
    ok: boolean
    message: string
  } | null>(null)
  const [fillingHints, setFillingHints] = useState(false)
  const [hintsMessage, setHintsMessage] = useState<string | null>(null)

  const hostSource = targetHost === LOCAL_HOST_VALUE ? "local" : targetHost
  const containersEnabled = expanded && !disabled && form.client === "docker"
  const localContainers = useLocalDockerContainers(
    containersEnabled && targetHost === LOCAL_HOST_VALUE
  )
  const serverContainers = useServerDockerContainers(
    targetHost === LOCAL_HOST_VALUE ? "" : targetHost,
    containersEnabled && targetHost !== LOCAL_HOST_VALUE
  )
  const containersQuery =
    targetHost === LOCAL_HOST_VALUE ? localContainers : serverContainers

  useEffect(() => {
    setTestResult(null)
  }, [form, targetHost, engine])

  const update = (patch: Partial<DatabaseConnectionFormValues>) =>
    onFormChange({ ...form, ...patch })

  const issue = databaseConnectionFormIssue(form)
  const canTest =
    !disabled &&
    !testing &&
    !fillingHints &&
    Boolean(databaseName.trim()) &&
    !issue

  async function handleTestConnection() {
    if (!canTest) {
      if (issue) setTestResult({ ok: false, message: issue })
      return
    }
    setTesting(true)
    setTestResult(null)
    try {
      const response = await fetch("/api/backups/database/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceKind: targetHost === LOCAL_HOST_VALUE ? "local" : "server",
          serverId: targetHost === LOCAL_HOST_VALUE ? null : targetHost,
          dbEngine: engine,
          dbClient: form.client,
          dbContainer: form.client === "docker" ? form.container.trim() : null,
          dbHost: form.host.trim() || "127.0.0.1",
          dbPort: form.port.trim() ? Number(form.port.trim()) : null,
          dbUser: form.user.trim(),
          dbPassword: form.password,
          sourcePath: databaseName.trim(),
          backupId,
          useStoredPassword: Boolean(
            backupId && hasSavedPassword && !form.password
          ),
          connectionOnly: createDatabase,
        }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        error?: string
        result?: string
      }
      if (!response.ok) {
        throw new Error(data.error || "Connection test failed")
      }
      setTestResult({
        ok: true,
        message: "Connection OK",
      })
    } catch (error) {
      setTestResult({
        ok: false,
        message:
          error instanceof Error ? error.message : "Connection test failed",
      })
    } finally {
      setTesting(false)
    }
  }

  async function handleContainerChange(name: string) {
    setHintsMessage(null)
    if (!name) {
      update({ container: "" })
      return
    }
    update({ container: name })
    if (!hostSource) return
    setFillingHints(true)
    try {
      const hints = await fetchContainerDbHints(hostSource, name)
      if (!hints.found) {
        setHintsMessage(
          "No database settings found in this container; fill the fields below."
        )
        return
      }
      const current = {
        dbEngine: engine,
        dbUser: form.user,
        dbPassword: form.password,
        sourcePath: databaseName,
        dbHost: form.host,
        dbPort: form.port,
      }
      const applied = applyContainerDbHintsToForm(current, hints, new Set())
      const filled = applied.changed.filter(
        (field) => field !== "dbEngine" && field !== "sourcePath"
      ).length
      onFormChange({
        ...form,
        container: name,
        user: applied.next.dbUser,
        password: applied.next.dbPassword,
        host: applied.next.dbHost || form.host,
        port: applied.next.dbPort,
      })
      setHintsMessage(
        filled > 0
          ? `Filled ${filled} connection field${filled === 1 ? "" : "s"} from the container.`
          : "Container selected; connection fields already filled."
      )
    } catch (error) {
      setHintsMessage(
        error instanceof Error ? error.message : "Could not inspect container"
      )
    } finally {
      setFillingHints(false)
    }
  }

  const containerNames = containersQuery.data ?? []
  const summary = `${form.user || "user"}@${form.host || "host"}${
    form.port.trim() ? `:${form.port.trim()}` : ""
  } · ${
    form.client === "docker"
      ? `docker ${form.container || "container"}`
      : "native client"
  }`

  return (
    <div className="space-y-3">
      <div className="rounded-md border">
        <button
          type="button"
          onClick={() => onExpandedChange(!expanded)}
          aria-expanded={expanded}
          aria-controls={`db-connection-fields-${entryId}`}
          className="flex w-full items-start justify-between gap-2 p-3 text-left text-sm"
        >
          <span className="min-w-0">
            <span className="block font-medium">Connection on the target</span>
            <span className="block break-all text-xs text-muted-foreground">
              {summary}
            </span>
          </span>
          {expanded ? (
            <ChevronDownIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          )}
        </button>

        {expanded ? (
          <div
            id={`db-connection-fields-${entryId}`}
            className="space-y-4 border-t p-3"
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`restore-db-client-${entryId}`}>Client</Label>
                <NativeSelect
                  id={`restore-db-client-${entryId}`}
                  value={form.client}
                  onChange={(event) =>
                    update({
                      client: event.target.value as "native" | "docker",
                    })
                  }
                  disabled={disabled}
                >
                  <option value="native">Native client on the host</option>
                  <option value="docker">Docker exec (into a container)</option>
                </NativeSelect>
              </div>

              {form.client === "docker" ? (
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={`restore-db-container-${entryId}`}>
                      Container
                    </Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2"
                      disabled={
                        disabled ||
                        fillingHints ||
                        containersQuery.isFetching
                      }
                      onClick={() => void containersQuery.refetch()}
                    >
                      <RefreshCwIcon className="h-3.5 w-3.5" />
                      Refresh
                    </Button>
                  </div>
                  <NativeSelect
                    id={`restore-db-container-${entryId}`}
                    value={form.container}
                    onChange={(event) =>
                      void handleContainerChange(event.target.value)
                    }
                    disabled={disabled || fillingHints || containersQuery.isLoading}
                  >
                    <option value="">
                      {containersQuery.isLoading
                        ? "Loading containers…"
                        : fillingHints
                          ? "Reading container…"
                          : "Select a container"}
                    </option>
                    {form.container &&
                    containersQuery.data &&
                    !containersQuery.data.includes(form.container) ? (
                      <option value={form.container}>
                        {form.container} (current)
                      </option>
                    ) : null}
                    {containerNames.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}

              <div className="space-y-1">
                <Label htmlFor={`restore-db-host-${entryId}`}>Host</Label>
                <Input
                  id={`restore-db-host-${entryId}`}
                  value={form.host}
                  onChange={(event) => update({ host: event.target.value })}
                  disabled={disabled}
                  placeholder="127.0.0.1"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`restore-db-port-${entryId}`}>Port</Label>
                <Input
                  id={`restore-db-port-${entryId}`}
                  value={form.port}
                  onChange={(event) => update({ port: event.target.value })}
                  disabled={disabled}
                  inputMode="numeric"
                  placeholder={engine === "postgres" ? "5432" : "3306"}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`restore-db-user-${entryId}`}>User</Label>
                <Input
                  id={`restore-db-user-${entryId}`}
                  value={form.user}
                  onChange={(event) => update({ user: event.target.value })}
                  disabled={disabled}
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`restore-db-password-${entryId}`}>
                  Password
                </Label>
                <Input
                  id={`restore-db-password-${entryId}`}
                  type="password"
                  value={form.password}
                  onChange={(event) => update({ password: event.target.value })}
                  disabled={disabled}
                  autoComplete="new-password"
                />
                <p className="text-xs text-muted-foreground">
                  {hasSavedPassword
                    ? "Leave empty to use the saved password"
                    : "No saved password — enter the database password"}
                </p>
              </div>
            </div>

            {containersQuery.isError && form.client === "docker" ? (
              <Alert variant="destructive">
                <AlertTriangleIcon className="h-4 w-4" />
                <AlertDescription>
                  {containersQuery.error instanceof Error
                    ? containersQuery.error.message
                    : "Could not list containers"}
                </AlertDescription>
              </Alert>
            ) : null}
            {hintsMessage ? (
              <p className="text-xs text-muted-foreground">{hintsMessage}</p>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              <LoadingButton
                type="button"
                variant="outline"
                size="sm"
                isLoading={testing}
                loadingText="Testing…"
                onClick={() => void handleTestConnection()}
                disabled={!canTest}
              >
                Test connection
              </LoadingButton>
              {testResult ? (
                <p
                  className={
                    testResult.ok
                      ? "text-xs text-emerald-700 dark:text-emerald-400"
                      : "text-xs text-destructive"
                  }
                  role="status"
                >
                  {testResult.message}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      {issue ? (
        <p className="text-xs text-destructive">{issue}</p>
      ) : null}

      {showCreateDatabase ? (
        <label className="flex items-start gap-2 rounded-md border p-3 text-sm">
          <input
            type="checkbox"
            checked={createDatabase}
            onChange={(event) => onCreateDatabaseChange(event.target.checked)}
            disabled={disabled}
            className="mt-0.5 size-4 shrink-0 accent-primary"
          />
          <span>
            Create the database if it does not exist
            <span className="block text-xs text-muted-foreground">
              It is only created after the backup passed its checks. A failed
              restore keeps it; the log says so.
            </span>
          </span>
        </label>
      ) : null}
    </div>
  )
}
