"use client"

import { HistoryIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { QueryState } from "@/components/ui/query-state"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  DEFAULT_TIMEZONE,
  formatInTimezone,
  isValidTimezone,
} from "@/lib/cron/format"
import { useAuditLog, type AuditEntry } from "@/lib/hooks/useAuditLog"
import { useSettings } from "@/lib/hooks/useSettings"

function actorLabel(entry: Pick<AuditEntry, "tokenName" | "tokenId">): string {
  const name = entry.tokenName?.trim()
  if (!name) return entry.tokenId ? "API token" : "Browser session"
  const lower = name.toLowerCase()
  if (lower === "session") return "Browser session"
  if (lower === "mcp") return "MCP"
  return name
}

export function AuditLogPanel() {
  const settingsQuery = useSettings()
  const configuredTimeZone = settingsQuery.settings.timezone?.trim() || ""
  const timeZone =
    configuredTimeZone && isValidTimezone(configuredTimeZone)
      ? configuredTimeZone
      : DEFAULT_TIMEZONE

  const [actionFilter, setActionFilter] = useState("")
  const filters = useMemo(
    () => ({ action: actionFilter || undefined }),
    [actionFilter]
  )
  const auditQuery = useAuditLog(filters)

  return (
    <Card id="audit-log" className="w-full scroll-mt-24">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <HistoryIcon className="h-5 w-5" />
          Audit log
        </CardTitle>
        <CardDescription>
          Actions performed by API tokens, MCP clients, and browser sessions.
          Entries are kept for 180 days.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-full space-y-1 sm:w-56">
            <Label htmlFor="audit-action-filter" className="text-xs">
              Filter by action
            </Label>
            <select
              id="audit-action-filter"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <option value="">All actions</option>
              {auditQuery.actions.map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </select>
          </div>
          {actionFilter ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setActionFilter("")}
            >
              Clear filter
            </Button>
          ) : null}
        </div>

        <QueryState
          query={auditQuery}
          dataLabel="audit log entries"
          isDataEmpty={(data) => {
            const pages = (
              data as { pages?: Array<{ entries?: unknown[] }> } | undefined
            )?.pages
            return (pages?.[0]?.entries?.length ?? 0) === 0
          }}
          emptyMessage="No audit log entries yet"
          emptyDescription="Token, MCP, restore, and remote command actions will appear here."
        >
          <div className="space-y-3">
            <div className="rounded-md border">
              <Table className="min-w-[560px]">
                <TableHeader>
                  <TableRow>
                    <TableHead>When</TableHead>
                    <TableHead>Actor</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Detail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {auditQuery.entries.map((entry) => {
                    const actor = actorLabel(entry)
                    return (
                      <TableRow key={entry.id}>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {formatInTimezone(new Date(entry.createdAt), timeZone)}
                        </TableCell>
                        <TableCell
                          className="max-w-[150px] truncate"
                          title={actor}
                        >
                          {actor}
                        </TableCell>
                        <TableCell>
                          <code className="text-xs">{entry.action}</code>
                        </TableCell>
                        <TableCell>
                          <Badge variant={entry.ok ? "success" : "destructive"}>
                            {entry.ok ? "ok" : "failed"}
                          </Badge>
                        </TableCell>
                        <TableCell
                          className="max-w-[220px] truncate text-xs text-muted-foreground"
                          title={entry.detail ?? undefined}
                        >
                          {entry.detail || "—"}
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">
                Showing {auditQuery.entries.length}{" "}
                {auditQuery.entries.length === 1 ? "entry" : "entries"} ·
                pruned after 180 days
              </p>
              {auditQuery.hasNextPage ? (
                <LoadingButton
                  type="button"
                  variant="outline"
                  size="sm"
                  isLoading={auditQuery.isFetchingNextPage}
                  loadingText="Loading…"
                  onClick={() => void auditQuery.fetchNextPage()}
                >
                  Load more
                </LoadingButton>
              ) : null}
            </div>
          </div>
        </QueryState>
      </CardContent>
    </Card>
  )
}
