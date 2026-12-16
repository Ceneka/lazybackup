"use client"

import { useQuery, type QueryClient } from "@tanstack/react-query"
import type { RunKind } from "@/lib/events/backup-events"

/** Matches the server-side live log cap (256 KiB, tail kept). */
export const LIVE_RUN_LOG_MAX_CHARS = 256 * 1024

export type LiveRunLog = {
  log: string
  phase: string | null
  updatedAt: string
}

export function liveLogKey(kind: RunKind, id: string) {
  return ["liveLog", kind, id] as const
}

function capLiveLog(text: string): string {
  if (text.length <= LIVE_RUN_LOG_MAX_CHARS) return text
  let dropped = text.length - LIVE_RUN_LOG_MAX_CHARS
  let marker = `…[truncated ${dropped} characters]\n`
  let keep = Math.max(0, LIVE_RUN_LOG_MAX_CHARS - marker.length)
  let tail = text.slice(-keep)
  const first = tail.charCodeAt(0)
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1)
  dropped = text.length - tail.length
  marker = `…[truncated ${dropped} characters]\n`
  if (marker.length + tail.length > LIVE_RUN_LOG_MAX_CHARS) {
    tail = tail.slice(
      Math.max(0, tail.length - Math.max(0, LIVE_RUN_LOG_MAX_CHARS - marker.length))
    )
  }
  return `${marker}${tail}`
}

/** Accumulate a `run.progress` event into the React Query live-log cache. */
export function appendLiveLogCache(
  queryClient: QueryClient,
  event: {
    kind: RunKind
    id: string
    phase?: string
    logAppend?: string
    at?: string
  }
): void {
  const key = liveLogKey(event.kind, event.id)
  queryClient.setQueryData<LiveRunLog | null>(key, (previous) => {
    const nextLog = event.logAppend
      ? capLiveLog((previous?.log ?? "") + event.logAppend)
      : previous?.log ?? ""
    return {
      log: nextLog,
      phase: event.phase ?? previous?.phase ?? null,
      updatedAt: event.at ?? new Date().toISOString(),
    }
  })
}

export function clearLiveLogCache(
  queryClient: QueryClient,
  kind: RunKind,
  id: string
): void {
  queryClient.setQueryData<LiveRunLog | null>(liveLogKey(kind, id), null)
}

/**
 * Subscribe to a run's live log accumulated from SSE `run.progress` events.
 * Never fetches: data is pushed by `BackupEventsProvider` into the cache.
 */
export function useLiveRunLog(
  kind: RunKind,
  id: string | null | undefined,
  enabled = true
) {
  return useQuery<LiveRunLog | null>({
    queryKey: liveLogKey(kind, id ?? ""),
    queryFn: () => null,
    enabled: Boolean(enabled && id),
    staleTime: Infinity,
    gcTime: 60_000,
  })
}
