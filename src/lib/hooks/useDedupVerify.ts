import type { BackupDedupVerifyResponse } from "@/lib/backup/dedup-verify"

export type DedupVerifyResponse = BackupDedupVerifyResponse

/**
 * Verify a backup's deduplicated chunk store. Read-only; `readData` also reads
 * every pack once and verifies its hash and every chunk blob.
 */
export async function verifyBackupDedup(
  backupId: string,
  readData: boolean
): Promise<DedupVerifyResponse> {
  const query = readData ? "?readData=1" : ""
  const response = await fetch(`/api/backups/${backupId}/verify${query}`)
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const record =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const error =
      typeof record.error === "string"
        ? record.error
        : `Failed to verify deduplicated storage (${response.status})`
    const details = typeof record.details === "string" ? record.details : ""
    throw new Error(details ? `${error}: ${details}` : error)
  }
  return body as DedupVerifyResponse
}
