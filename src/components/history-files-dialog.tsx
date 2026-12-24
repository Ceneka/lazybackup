"use client"

import {
  HistoryRestoreButton,
  type HistoryRestoreEntry,
  type HistoryRestoreResult,
} from "@/components/history-restore-button"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import {
  canRestoreBackup,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import {
  useDownloadHistoryFiles,
  useHistoryFileList,
  type HistoryFileEntry,
  type HistoryFileListPage,
} from "@/lib/hooks/useHistoryFiles"
import { cn, formatBytes } from "@/lib/utils"
import { format } from "date-fns"
import {
  AlertCircleIcon,
  CheckIcon,
  DownloadIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LinkIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react"
import { useEffect, useMemo, useState, type ReactNode } from "react"

type HistoryFilesDialogProps = {
  entry: HistoryRestoreEntry
  children?: ReactNode
  size?: "sm" | "default"
  variant?: "ghost" | "outline" | "secondary"
  className?: string
  onRestored?: (result: HistoryRestoreResult) => void
}

function entryTypeIcon(entry: HistoryFileEntry) {
  if (entry.type === "dir") return <FolderIcon className="h-4 w-4 text-amber-600 dark:text-amber-400" />
  if (entry.type === "symlink") return <LinkIcon className="h-4 w-4 text-muted-foreground" />
  return <FileIcon className="h-4 w-4 text-muted-foreground" />
}

function formatMtime(mtime: number): string {
  if (!mtime || !Number.isFinite(mtime)) return "—"
  try {
    return format(new Date(mtime * 1000), "PP")
  } catch {
    return "—"
  }
}

function pageStatus(pages: HistoryFileListPage[] | undefined):
  | { status: "loading" }
  | { status: "ready" }
  | { status: "indexing"; progress?: { processedBytes: number; totalBytes: number | null } }
  | { status: "waiting"; message: string } {
  if (!pages || pages.length === 0) return { status: "loading" }
  const waiting = pages.find((page) => page.status === "waiting")
  if (waiting && waiting.status === "waiting") {
    return { status: "waiting", message: waiting.message }
  }
  const indexing = pages.find((page) => page.status === "indexing")
  if (indexing && indexing.status === "indexing") {
    return { status: "indexing", progress: indexing.progress }
  }
  return { status: "ready" }
}

export function HistoryFilesDialog({
  entry,
  children,
  size = "sm",
  variant = "ghost",
  className,
  onRestored,
}: HistoryFilesDialogProps) {
  const eligibility = restoreEligibilityFromHistory(entry)
  const sourceType = eligibility.sourceType || entry.backupConfig?.sourceType || "path"
  const eligible =
    (sourceType === "path" || sourceType === "docker_volume") &&
    canRestoreBackup(eligibility)
  const canRestore = canRestoreBackup(eligibility)

  const [open, setOpen] = useState(false)
  const [currentPath, setCurrentPath] = useState("")
  const [searchInput, setSearchInput] = useState("")
  const [searchQuery, setSearchQuery] = useState("")
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [downloadState, setDownloadState] = useState<string | null>(null)

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setSearchQuery(searchInput.trim())
    }, 250)
    return () => window.clearTimeout(handle)
  }, [searchInput])

  useEffect(() => {
    if (!open) {
      setRestoreOpen(false)
      setDownloadState(null)
    }
  }, [open])

  const query = useHistoryFileList(
    entry.id,
    { path: currentPath, search: searchQuery, limit: 200 },
    { enabled: open && eligible }
  )
  const downloadMutation = useDownloadHistoryFiles(entry.id)

  const pages = query.data?.pages
  const state = pageStatus(pages)
  const entries = useMemo(
    () =>
      (pages ?? []).flatMap((page) =>
        page.status === "ready" ? page.entries : []
      ),
    [pages]
  )
  const lastPage = pages?.[pages.length - 1]
  const nextCursor =
    lastPage?.status === "ready" ? lastPage.nextCursor : null
  const truncated = (pages ?? []).some(
    (page) => page.status === "ready" && page.truncated
  )

  const toggle = (path: string) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const clearSelection = () => setSelected(new Set())

  const navigate = (path: string) => {
    setCurrentPath(path)
    setSearchInput("")
    setSearchQuery("")
  }

  const breadcrumbs = useMemo(() => {
    const parts = currentPath ? currentPath.split("/") : []
    const crumbs: Array<{ label: string; path: string }> = [
      { label: "Backup", path: "" },
    ]
    let acc = ""
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part
      crumbs.push({ label: part, path: acc })
    }
    return crumbs
  }, [currentPath])

  if (!eligible) return null

  const errorMessage =
    query.error instanceof Error
      ? query.error.message
      : query.error
        ? "Failed to load files"
        : null
  const selectedPaths = [...selected]
  const allVisibleSelected =
    entries.length > 0 && entries.every((item) => selected.has(item.path))

  const toggleSelectVisible = () => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (allVisibleSelected) {
        for (const item of entries) next.delete(item.path)
      } else {
        for (const item of entries) next.add(item.path)
      }
      return next
    })
  }

  const handleDownload = () => {
    if (selectedPaths.length === 0) return
    setDownloadState(null)
    downloadMutation.mutate(
      {
        paths: selectedPaths,
        onProgress: (progress) => {
          if (progress.status === "waiting") {
            setDownloadState(progress.message)
          } else if (progress.status === "indexing") {
            const processed = progress.progress?.processedBytes
            setDownloadState(
              processed != null
                ? `Indexing archive… ${formatBytes(processed)} processed`
                : "Indexing archive…"
            )
          }
        },
      },
      {
        onError: (error) => {
          setDownloadState(
            error instanceof Error ? error.message : "Failed to download files"
          )
        },
      }
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) {
          setRestoreOpen(false)
        }
      }}
    >
      <DialogTrigger asChild>
        {children || (
          <Button type="button" variant={variant} size={size} className={className}>
            <FolderOpenIcon className="h-3.5 w-3.5" />
            Browse files
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderOpenIcon className="h-5 w-5" />
            Browse backup files
          </DialogTitle>
          <DialogDescription>
            Inspect, download, or selectively restore files from this backup.
            Downloads are always decrypted (plaintext), even when the backup is
            encrypted.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <nav
              aria-label="Breadcrumb"
              className="-ml-1 flex min-w-0 flex-1 flex-wrap items-center gap-1 text-sm"
            >
              {breadcrumbs.map((crumb, index) => (
                <span key={crumb.path || "root"} className="flex items-center gap-1">
                  {index > 0 ? <span className="text-muted-foreground">/</span> : null}
                  <button
                    type="button"
                    className={cn(
                      "max-w-[16rem] truncate rounded px-1 py-1 hover:bg-muted max-sm:py-2",
                      index === breadcrumbs.length - 1
                        ? "font-medium"
                        : "text-muted-foreground"
                    )}
                    onClick={() => navigate(crumb.path)}
                  >
                    {crumb.label}
                  </button>
                </span>
              ))}
            </nav>
            <div className="relative w-full sm:w-64">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="Search files…"
                aria-label="Search files"
                className="pl-8"
              />
            </div>
          </div>

          {searchQuery ? (
            <p className="text-xs text-muted-foreground">
              Showing matches for <span className="font-medium">{searchQuery}</span>
              {currentPath ? ` under ${currentPath}` : ""}
            </p>
          ) : null}

          <div className="min-h-[16rem] overflow-hidden rounded-lg border">
            {errorMessage ? (
              <div className="p-4">
                <Alert variant="destructive">
                  <AlertCircleIcon aria-hidden />
                  <AlertTitle>Could not load files</AlertTitle>
                  <AlertDescription className="break-words">
                    {errorMessage}
                  </AlertDescription>
                </Alert>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => void query.refetch()}
                >
                  Retry
                </Button>
              </div>
            ) : state.status === "loading" ? (
              <div className="flex items-center gap-3 p-6 text-sm text-muted-foreground">
                <div className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
                Loading files…
              </div>
            ) : state.status === "indexing" ? (
              <div className="space-y-3 p-6" aria-live="polite">
                <Progress
                  value={
                    state.progress?.totalBytes
                      ? Math.min(
                          100,
                          (state.progress.processedBytes /
                            state.progress.totalBytes) *
                            100
                        )
                      : undefined
                  }
                  className="animate-pulse"
                />
                <p className="text-sm font-medium">Indexing archive…</p>
                <p className="text-xs text-muted-foreground">
                  Building a local file index for this run. This happens once
                  and continues in the background.
                  {state.progress?.processedBytes != null
                    ? ` ${formatBytes(state.progress.processedBytes)} processed.`
                    : ""}
                </p>
              </div>
            ) : state.status === "waiting" ? (
              <div className="space-y-3 p-6" aria-live="polite">
                <Progress value={35} className="animate-pulse" />
                <p className="text-sm font-medium">{state.message}</p>
                <p className="text-xs text-muted-foreground">
                  Keep your friend’s app running — the file list will appear
                  automatically once the backup data arrives.
                </p>
              </div>
            ) : entries.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 p-8 text-center text-sm text-muted-foreground">
                <FolderOpenIcon className="h-8 w-8 opacity-40" />
                {searchQuery ? (
                  <p>No files match “{searchQuery}”.</p>
                ) : (
                  <p>This folder is empty.</p>
                )}
              </div>
            ) : (
              <div className="max-h-[50vh] overflow-auto">
                <div className="flex items-center justify-between border-b bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleSelectVisible}
                      aria-label="Select all visible files"
                      className="size-4 accent-primary"
                    />
                    Select visible
                  </label>
                  <span>
                    {entries.length} {entries.length === 1 ? "item" : "items"}
                  </span>
                </div>
                <ul className="divide-y">
                  {entries.map((item) => {
                    const checked = selected.has(item.path)
                    const isDir = item.type === "dir"
                    return (
                      <li
                        key={item.path}
                        className={cn(
                          "flex items-center gap-3 px-3 py-2 text-sm",
                          checked ? "bg-primary/5" : undefined
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggle(item.path)}
                          aria-label={`Select ${item.path}`}
                          className="size-4 shrink-0 accent-primary"
                        />
                        <span className="shrink-0">{entryTypeIcon(item)}</span>
                        <div className="min-w-0 flex-1">
                          {isDir ? (
                            <button
                              type="button"
                              onClick={() => navigate(item.path)}
                              className="block max-w-full truncate text-left font-medium hover:underline max-sm:-my-1.5 max-sm:py-1.5"
                              title={item.path}
                            >
                              {item.name}/
                            </button>
                          ) : (
                            <span
                              className="block max-w-full truncate font-medium"
                              title={item.path}
                            >
                              {item.name}
                            </span>
                          )}
                          {searchQuery || item.type === "symlink" ? (
                            <span className="block truncate text-xs text-muted-foreground">
                              {item.type === "symlink"
                                ? `${item.path} → ${item.linkTarget ?? "?"}`
                                : item.path}
                            </span>
                          ) : null}
                        </div>
                        <div className="hidden shrink-0 text-right text-xs tabular-nums text-muted-foreground sm:block">
                          <div>{isDir ? "—" : formatBytes(item.size)}</div>
                          <div>{formatMtime(item.mtime)}</div>
                        </div>
                        <div className="shrink-0 text-right text-xs tabular-nums text-muted-foreground sm:hidden">
                          {isDir ? "dir" : formatBytes(item.size)}
                        </div>
                      </li>
                    )
                  })}
                </ul>
                {truncated ? (
                  <p className="border-t px-3 py-2 text-xs text-muted-foreground">
                    Search stopped at the safety limit; refine your search to see
                    more matches.
                  </p>
                ) : null}
              </div>
            )}
          </div>

          {nextCursor ? (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void query.fetchNextPage()}
                disabled={query.isFetchingNextPage}
              >
                {query.isFetchingNextPage ? "Loading…" : "Load more"}
              </Button>
            </div>
          ) : null}

          {downloadState ? (
            <Alert>
              <AlertDescription>{downloadState}</AlertDescription>
            </Alert>
          ) : null}
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-medium">
              {selectedPaths.length} selected
            </span>
            {selectedPaths.length > 0 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={clearSelection}
              >
                <XIcon className="h-3.5 w-3.5" />
                Clear
              </Button>
            ) : null}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:flex">
            <Button
              type="button"
              variant="outline"
              className="max-sm:px-2"
              disabled={selectedPaths.length === 0 || downloadMutation.isPending}
              onClick={handleDownload}
            >
              <DownloadIcon className="h-4 w-4" />
              {downloadMutation.isPending ? "Downloading…" : "Download"}
            </Button>
            {canRestore ? (
              <HistoryRestoreButton
                entry={entry}
                open={restoreOpen}
                onOpenChange={setRestoreOpen}
                includePaths={selectedPaths}
                hideTrigger
                onRestored={(result) => {
                  onRestored?.(result)
                }}
              >
                <span />
              </HistoryRestoreButton>
            ) : null}
            <Button
              type="button"
              className="max-sm:px-2"
              disabled={selectedPaths.length === 0 || !canRestore}
              onClick={() => setRestoreOpen(true)}
            >
              {restoreOpen ? (
                <CheckIcon className="h-4 w-4" />
              ) : (
                <RotateCcwIcon className="h-4 w-4" />
              )}
              Restore selected…
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
