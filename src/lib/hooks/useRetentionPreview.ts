import { useQuery } from "@tanstack/react-query"

export type RetentionPreviewMode = "count" | "gfs" | "files" | "none"

export type RetentionPreviewItem = {
  name: string
  /** Version calendar day (YYYY-MM-DD); ISO mtime for age-based files. */
  date: string | null
  keep: boolean
  /** Rules that keep the item (`newest`, `daily 2026-12-10`, …). */
  reasons: string[]
}

export type RetentionPreview = {
  supported: boolean
  destinationKind: string
  mode: RetentionPreviewMode | null
  timeZone: string
  keepCount: number
  deleteCount: number
  items: RetentionPreviewItem[]
  truncated: boolean
  warnings: string[]
  reason?: string
  policy: {
    versionRetention:
      | { mode: "count"; versionsToKeep: number }
      | { mode: "gfs"; keepDaily: number; keepWeekly: number; keepMonthly: number }
      | null
    fileRetention: { maxAge: number; unit: "days" | "months"; minKeep: number } | null
  }
}

/** Unsaved retention values from the edit form (same names as the schema). */
export type RetentionPreviewOverrides = Partial<{
  enableVersioning: boolean
  versionsToKeep: number | null
  versionRetentionMode: "count" | "gfs"
  gfsKeepDaily: number | null
  gfsKeepWeekly: number | null
  gfsKeepMonthly: number | null
  enableFileRetention: boolean
  retentionMaxAge: number | null
  retentionMaxAgeUnit: "days" | "months"
  retentionMinKeep: number | null
}>

export const retentionPreviewQueryKey = (
  backupId: string,
  overrides?: RetentionPreviewOverrides
) => ["retentionPreview", backupId, overrides ?? null] as const

function queryString(overrides: RetentionPreviewOverrides | undefined): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue
    // An empty value clears a nullable field (e.g. versionsToKeep).
    params.set(key, value === null ? "" : String(value))
  }
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ""
}

function previewErrorMessage(body: unknown, status: number): string {
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const error =
    typeof record.error === "string"
      ? record.error
      : `Failed to preview retention (${status})`
  const details = Array.isArray(record.details)
    ? record.details
        .map((issue) => {
          if (!issue || typeof issue !== "object") return null
          const entry = issue as { path?: unknown; message?: unknown }
          const path = Array.isArray(entry.path) ? entry.path.join(".") : ""
          const message = typeof entry.message === "string" ? entry.message : ""
          return [path, message].filter(Boolean).join(": ")
        })
        .filter((detail): detail is string => Boolean(detail))
        .join("; ")
    : ""
  return details ? `${error}: ${details}` : error
}

/**
 * Preview what a retention policy would delete. Read-only: the server lists
 * the destination and names the keep/delete sets without touching anything.
 */
export function useRetentionPreview(options: {
  backupId: string
  overrides?: RetentionPreviewOverrides
  enabled: boolean
}) {
  const { backupId, overrides, enabled } = options
  return useQuery({
    queryKey: retentionPreviewQueryKey(backupId, overrides),
    queryFn: async () => {
      const response = await fetch(
        `/api/backups/${backupId}/retention-preview${queryString(overrides)}`
      )
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        throw new Error(previewErrorMessage(body, response.status))
      }
      return (await response.json()) as RetentionPreview
    },
    enabled: enabled && Boolean(backupId),
    // A failed listing (offline server) should show the error, not retry-loop.
    retry: false,
    staleTime: 0,
  })
}
