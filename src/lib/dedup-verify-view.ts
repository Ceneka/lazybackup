import type { ArtifactDamage } from "@/lib/backup/artifact-damage"

/** Status of one `verify_runs` row (`running`/`waiting` are in flight). */
export type VerifyRunStatus = "running" | "waiting" | "ok" | "problems" | "failed" | "unavailable"

export type VerifyRunKind = "verify" | "repair" | "restore_test"

export type VerifyIssue = {
  severity: "error" | "warning"
  code: string
  message: string
  object?: string
  count?: number
  examples?: string[]
}

export type VerifyProgress = {
  phase: "metadata" | "data"
  packsDone: number
  packsTotal: number
  bytesDone: number
  bytesTotal: number
}

export type VerifyDamage = {
  packs: string[]
  indexes: string[]
  truncated: boolean
  manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>
}

export type VerifyResultPayload = {
  destinationKind: string
  checkedAt: string
  expectedManifests: number
  ignoredHistoryRuns: number
  ok: boolean
  readData: boolean
  label: string
  manifests: { count: number; references: number }
  indexes: { count: number }
  packs: { count: number; bytes: number; orphans: number }
  chunks: { live: number; missing: number }
  issues: VerifyIssue[]
  errorCount: number
  warningCount: number
  damage: VerifyDamage
}

export type RepairResultPayload = {
  checkedPacks: number
  healthyPacks: string[]
  retiredPacks: string[]
  retiredIndexes: string[]
  salvagedChunks: number
  writtenPacks: number
  lostChunks: number
  skipped: Array<{ object: string; reason: string }>
}

export type RepairRunResult = {
  repair: RepairResultPayload
  verify: VerifyResultPayload
}

export type RestoreTestResultPayload = {
  kind: "restore_test"
  ok: boolean
  status: "ok" | "failed" | "unavailable"
  checkedAt: string
  historyId: string | null
  sourceType: string
  summary: string
  durationMs: number
  engine?: string | null
  image?: string | null
  host?: "local" | "server" | "none" | null
  cancelled?: boolean
  unavailableReason?: string | null
  details?: Record<string, unknown>
}

export type VerifyRunResult =
  | VerifyResultPayload
  | RepairRunResult
  | RestoreTestResultPayload

export type VerifyRunSummary = {
  id: string
  configId: string
  kind: VerifyRunKind
  readData: boolean
  startTime: string
  endTime: string | null
  status: VerifyRunStatus
  result: unknown
  errorMessage: string | null
  triggeredBy: string | null
}

export type RunningVerifySnapshot = {
  id: string
  configId: string
  kind: VerifyRunKind
  readData: boolean
  status: "running" | "waiting"
  triggeredBy: string | null
  startTime: string
  progress: VerifyProgress | null
  phase: string | null
}

export type BackupVerifySummary = {
  runs: VerifyRunSummary[]
  running: RunningVerifySnapshot | null
  lastOk: string | null
  lastDeepOk: string | null
}

export type BackupRestoreTestSummary = {
  runs: VerifyRunSummary[]
  running: RunningVerifySnapshot | null
  lastSuccess: string | null
  lastFinished: string | null
}

export type VerifyRunDetail = {
  id: string
  configId: string
  kind: VerifyRunKind
  readData: boolean
  startTime: string
  endTime: string | null
  status: VerifyRunStatus
  result: VerifyRunResult | null
  errorMessage: string | null
  logOutput: string | null
  triggeredBy: string | null
  progress?: VerifyProgress | null
  livePhase?: string | null
  liveLog?: boolean
}

/**
 * Destination kinds verification cannot handle. Bro Space peers are supported
 * (the friend checks its own disk), so every destination kind is accepted.
 */
export const DEDUP_VERIFY_UNSUPPORTED_DESTINATIONS: readonly string[] = []

export function isDedupVerifyDestinationSupported(
  destinationKind: string | null | undefined
): boolean {
  if (!destinationKind) return true
  return !DEDUP_VERIFY_UNSUPPORTED_DESTINATIONS.includes(destinationKind)
}

export function isRepairRunResult(
  result: VerifyRunResult | null | undefined
): result is RepairRunResult {
  return Boolean(
    result &&
      typeof result === "object" &&
      "repair" in result &&
      "verify" in result
  )
}

export function isRestoreTestRunResult(
  result: VerifyRunResult | null | undefined
): result is RestoreTestResultPayload {
  return Boolean(
    result &&
      typeof result === "object" &&
      "kind" in result &&
      result.kind === "restore_test"
  )
}

export function verifyPayloadOf(
  result: VerifyRunResult | null | undefined
): VerifyResultPayload | null {
  if (!result) return null
  if (isRestoreTestRunResult(result)) return null
  return isRepairRunResult(result) ? result.verify : result
}

export function describeVerifyKind(
  kind: VerifyRunKind,
  readData: boolean
): string {
  if (kind === "repair") return "Repair"
  if (kind === "restore_test") return "Restore test"
  return readData ? "Deep check" : "Quick check"
}

export function formatVerifyTrigger(
  triggeredBy: string | null | undefined
): string {
  const value = triggeredBy?.trim()
  if (!value) return "Unknown"
  if (value === "session") return "Web UI"
  if (value === "mcp") return "MCP"
  if (value === "schedule") return "Schedule"
  if (value === "after-run") return "Automatic after a backup"
  return `API token "${value}"`
}

export function describeVerifyStatus(status: VerifyRunStatus): string {
  switch (status) {
    case "running":
      return "Running"
    case "waiting":
      return "Waiting"
    case "ok":
      return "OK"
    case "problems":
      return "Problems found"
    case "failed":
      return "Failed"
    case "unavailable":
      return "Not available here"
  }
}

export function isRepairableDamage(
  damage: VerifyDamage | null | undefined
): boolean {
  if (!damage) return false
  return damage.packs.length > 0 || damage.indexes.length > 0
}

export function damagedRunCount(damage: VerifyDamage | null | undefined): number {
  return damage?.manifests?.length ?? 0
}

export function damageChunkTotals(
  damage: VerifyDamage | null | undefined
): { missing: number; damaged: number } {
  let missing = 0
  let damaged = 0
  for (const manifest of damage?.manifests ?? []) {
    missing += manifest.missingChunks || 0
    damaged += manifest.damagedChunks || 0
  }
  return { missing, damaged }
}

const ISSUE_PLAIN_LABELS: Record<string, string> = {
  "identities-missing": "Encryption key unavailable",
  "manifest-unreadable": "Backup record unreadable",
  "manifest-invalid": "Backup record invalid",
  "manifest-store-mismatch": "Backup record points to the wrong store",
  "manifest-hash-mismatch": "Backup record does not match run history",
  "manifest-missing": "Backup record missing",
  "index-invalid": "Chunk index damaged",
  "chunk-missing": "Chunks missing",
  "pack-unreadable": "Pack could not be read",
  "pack-oversized": "Pack has an invalid size",
  "pack-corrupt": "Pack is damaged",
  "chunk-corrupt": "Chunk data is damaged",
  "orphan-pack": "Leftover pack",
  "orphan-index": "Leftover index",
  "unreferenced-pack": "Unused pack",
  "peer-not-delivered": "Not delivered to your friend yet",
  "peer-read-error": "Could not read data on your friend's disk",
  "peer-pack-missing": "Chunk pack missing on your friend's disk",
  "peer-pack-corrupt": "Chunk pack damaged on your friend's disk",
  "peer-pack-size-mismatch": "Chunk pack on your friend's disk has the wrong size",
  "peer-index-missing": "Chunk index missing on your friend's disk",
  "peer-index-corrupt": "Chunk index damaged on your friend's disk",
  "peer-index-size-mismatch": "Chunk index on your friend's disk has the wrong size",
  "peer-manifest-missing": "Backup record missing on your friend's disk",
  "peer-manifest-corrupt": "Backup record damaged on your friend's disk",
  "peer-manifest-size-mismatch": "Backup record on your friend's disk has the wrong size",
}

export function issuePlainLabel(code: string): string {
  return ISSUE_PLAIN_LABELS[code] ?? "Problem"
}

export function describeVerifyProgress(
  phase: string | null | undefined,
  progress: VerifyProgress | null | undefined
): { title: string; percent: number | null } {
  const progressPhase = progress?.phase
  const total = progress?.packsTotal ?? 0
  const done = progress?.packsDone ?? 0
  const percent =
    total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : null
  if (progressPhase === "data" || phase === "data") {
    return { title: "Reading every pack and checking chunks", percent }
  }
  if (progressPhase === "metadata" || phase === "metadata") {
    return {
      title: "Checking manifests, indexes and chunk locations",
      percent,
    }
  }
  if (phase === "waiting for backup") {
    return { title: "Waiting for the running backup to finish", percent: null }
  }
  if (phase === "waiting for friend") {
    return { title: "Waiting for your friend's app to check its disk", percent: null }
  }
  if (phase === "repair") {
    return { title: "Repairing storage", percent: null }
  }
  return { title: "Starting check…", percent }
}

const plural = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`

export function artifactDamageSummary(damage: {
  missingChunks: number
  damagedChunks: number
}): string {
  const parts: string[] = []
  if (damage.missingChunks > 0) {
    parts.push(`${plural(damage.missingChunks, "chunk")} missing`)
  }
  if (damage.damagedChunks > 0) {
    parts.push(`${plural(damage.damagedChunks, "chunk")} damaged`)
  }
  if (parts.length === 0) return "its backup record is missing or unreadable"
  return parts.join(" and ")
}

export function artifactDamageTooltip(damage: ArtifactDamage): string {
  return `Stored data for this run is damaged (${artifactDamageSummary(damage)}). Restoring it will most likely fail. Open the backup, run Verify, then Repair, then run a new backup.`
}
