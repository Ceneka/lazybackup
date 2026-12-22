import { ApiError, readApiError } from "@/lib/api/client-error"
import { useInfiniteQuery, useMutation } from "@tanstack/react-query"
import { toast } from "sonner"

export type HistoryFileEntry = {
  name: string
  path: string
  type: "file" | "dir" | "symlink"
  size: number
  mtime: number
  mode: number
  linkTarget?: string
}

export type HistoryFileIndexProgress = {
  processedBytes: number
  totalBytes: number | null
}

export type HistoryFileListPage =
  | {
      status: "ready"
      entries: HistoryFileEntry[]
      nextCursor: string | null
      truncated?: boolean
    }
  | { status: "indexing"; progress?: HistoryFileIndexProgress }
  | { status: "waiting"; recallId: string; message: string }

export const historyFilesKeys = {
  list: (
    historyId: string,
    params: { path: string; search: string; limit: number }
  ) =>
    [
      "historyFiles",
      historyId,
      params.path,
      params.search,
      params.limit,
    ] as const,
}

async function fetchFilesPage(
  historyId: string,
  params: { path: string; search: string; limit: number; cursor: string | null },
  signal?: AbortSignal
): Promise<HistoryFileListPage> {
  const searchParams = new URLSearchParams()
  if (params.path) searchParams.set("path", params.path)
  if (params.search) searchParams.set("search", params.search)
  if (params.cursor) searchParams.set("cursor", params.cursor)
  searchParams.set("limit", String(params.limit))
  const res = await fetch(
    `/api/history/${encodeURIComponent(historyId)}/files?${searchParams.toString()}`,
    { signal }
  )
  if (res.status === 202) {
    return (await res.json()) as HistoryFileListPage
  }
  if (!res.ok) {
    const { message } = await readApiError(res)
    throw new ApiError(message, { status: res.status })
  }
  return (await res.json()) as HistoryFileListPage
}

/**
 * Paginated file listing/search for one history run. Polls while the archive
 * index is being built or a Bro Space recall is pending.
 */
export function useHistoryFileList(
  historyId: string,
  params: { path?: string; search?: string; limit?: number },
  options: { enabled?: boolean } = {}
) {
  const path = params.path ?? ""
  const search = params.search ?? ""
  const limit = params.limit ?? 200
  return useInfiniteQuery({
    queryKey: historyFilesKeys.list(historyId, { path, search, limit }),
    queryFn: ({ pageParam, signal }) =>
      fetchFilesPage(
        historyId,
        { path, search, limit, cursor: pageParam ?? null },
        signal
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) =>
      lastPage.status === "ready" && lastPage.nextCursor
        ? lastPage.nextCursor
        : undefined,
    enabled: options.enabled !== false && Boolean(historyId),
    retry: false,
    refetchInterval: (query) => {
      const pages = query.state.data?.pages
      if (!pages || pages.length === 0) return false
      const active = pages.some(
        (page) => page.status === "indexing" || page.status === "waiting"
      )
      return active ? 1500 : false
    },
  })
}

function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null
  const match = /filename="([^"]+)"/i.exec(header)
  if (match?.[1]) return match[1]
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1])
    } catch {
      return star[1]
    }
  }
  return null
}

export type DownloadProgressState =
  | { status: "indexing"; progress?: HistoryFileIndexProgress }
  | { status: "waiting"; message: string }

export type DownloadSelectionVariables = {
  paths: string[]
  onProgress?: (state: DownloadProgressState) => void
}

/** Download selected files (plaintext) via the browser, polling 202 states. */
export function useDownloadHistoryFiles(historyId: string) {
  return useMutation({
    mutationFn: async ({ paths, onProgress }: DownloadSelectionVariables) => {
      const query = paths
        .map((item) => `path=${encodeURIComponent(item)}`)
        .join("&")
      const url = `/api/history/${encodeURIComponent(historyId)}/files/download?${query}`
      for (let attempt = 0; ; attempt += 1) {
        const res = await fetch(url)
        if (res.status === 202) {
          const data = (await res.json()) as
            | { status: "waiting"; message?: string }
            | { status: "indexing"; progress?: HistoryFileIndexProgress }
          if (data.status === "waiting") {
            onProgress?.({
              status: "waiting",
              message: data.message || "Waiting for your friend's app…",
            })
            if (attempt > 300) {
              throw new Error("Timed out waiting for the friend's app")
            }
            await new Promise((resolve) => setTimeout(resolve, 2000))
          } else {
            onProgress?.({ status: "indexing", progress: data.progress })
            if (attempt > 300) throw new Error("Timed out indexing the archive")
            await new Promise((resolve) => setTimeout(resolve, 1000))
          }
          continue
        }
        if (!res.ok) {
          const { message } = await readApiError(res)
          throw new Error(message)
        }
        const blob = await res.blob()
        const filename =
          filenameFromDisposition(res.headers.get("content-disposition")) ||
          "download"
        const objectUrl = URL.createObjectURL(blob)
        const anchor = document.createElement("a")
        anchor.href = objectUrl
        anchor.download = filename
        anchor.style.display = "none"
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
        return { filename, size: blob.size }
      }
    },
    onSuccess: (result) => {
      toast.success(`Downloaded ${result.filename}`)
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : "Failed to download files"
      )
    },
  })
}
