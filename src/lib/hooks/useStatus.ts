import { useQuery } from "@tanstack/react-query"
import type {
  StatusCheck,
  StatusSeverity,
  StatusSummary,
} from "@/lib/status/build-status"
import type { RestoreTargetSummary } from "@/lib/backup/restore-target-summary"
import type { SecurityAdvisory } from "@/lib/version/advisories"

export type StatusData = {
  generatedAt: string
  timezone: string
  /** Scheduled/catch-up/retry runs waiting for a concurrency slot. */
  queuedRuns?: {
    configId: string
    name: string
    queuedAt: string
    reason: "schedule" | "catch-up" | "retry"
  }[]
  summary: StatusSummary
  auth: {
    authEnabled: boolean
    hasPassword: boolean
    hasPasskeys: boolean
    passkeyCount: number
  }
  encryption: {
    configured: boolean
    needsExportAck: boolean
    encryptionInUse: boolean
    keyCount: number
    recoveryRecipientCount: number
    activeKeyExportAcknowledged: boolean
    compromisedKeyCount: number
  }
  instanceBackup: {
    configCount: number
    enabledCount: number
    withPassphraseCount: number
    lastSuccess: null | {
      configId: string
      configName: string
      historyId: string
      startTime: string
      endTime: string | null
      artifactPath: string | null
      ageDays: number
    }
  }
  notifications: {
    failureWebhookConfigured: boolean
    successPingConfigured?: boolean
  }
  apiTokens: {
    activeCount: number
    remoteExecCount: number
  }
  backups: {
    total: number
    enabled: number
    encryptedOrPeerCount: number
    failedLast24h: number
    overdueSchedules?: { id: string; name: string }[]
  }
  restores?: {
    lastSuccess: {
      id: string
      historyId: string | null
      configId: string
      startTime: string
      ageDays: number
      target: RestoreTargetSummary | null
    } | null
  }
  servers: {
    total: number
    passwordOnlyCount: number
  }
  cookieSecure: boolean
  /** Latest release + affecting advisories; null when the check is off/unknown. */
  update?: {
    available: boolean
    latest: string | null
    htmlUrl: string | null
    current: string | null
    advisories: SecurityAdvisory[]
  } | null
  checks: StatusCheck[]
}

export type { StatusCheck, StatusSeverity, StatusSummary }

export const statusKeys = {
  all: ["status"] as const,
}

export function useStatus() {
  return useQuery({
    queryKey: statusKeys.all,
    queryFn: async (): Promise<StatusData> => {
      const res = await fetch("/api/status")
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error((err as { error?: string }).error || "Failed to load status")
      }
      return res.json()
    },
    refetchInterval: 60_000,
  })
}
