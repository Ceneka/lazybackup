import type { EndpointKind } from "@/lib/backup/destination"
import { parseBandwidthLimitMbps } from "@/lib/backup/bandwidth"
import { LINKED_COPY_SCHEDULE, LINKED_COPY_SOURCE_PATH } from "@/lib/backup/linked-copy"
import { preserveMetadataCombinationIssue } from "@/lib/backup/preserve-metadata"

export type SourceKind = EndpointKind | "git"

/** "90" → 90; empty/undefined → null (no limit). Validation happens server-side. */
export function parseRunTimeoutMinutes(value: string | null | undefined): number | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/** "7" → 7; empty → null (off). Server validates 0–365. */
export function parseRestoreTestIntervalDays(value: string | null | undefined): number | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

export type BackupFormData = {
  name: string
  sourceKind: SourceKind
  serverId: string
  sourceS3ProfileId: string
  sourceGitRepoId: string
  destinationKind: EndpointKind
  destinationServerId: string
  destinationS3ProfileId: string
  destinationPeerId: string
  sourceType: "path" | "docker_volume" | "database" | "lazybackup_instance" | "git_repo"
  sourcePath: string
  destinationPath: string
  schedule: string
  excludePatterns: string
  includePaths: string
  preBackupCommands: string
  postBackupCommands: string
  onFailureCommands: string
  dbEngine: "postgres" | "mysql" | "mariadb" | "sqlite"
  dbClient: "native" | "docker"
  dbContainer: string
  dbHost: string
  dbPort: string
  dbUser: string
  dbPassword: string
  /** Edit only: a password is already stored (API never returns it) */
  hasDbPassword?: boolean
  instanceBackupPassphrase: string
  hasInstanceBackupPassphrase?: boolean
  enabled: boolean
  enableEncryption: boolean
  enableDedup: boolean
  deleteExtraneous: boolean
  /** Plain path trees: rsync -H -A -X -S --numeric-ids (hard links, ACLs, xattrs, sparse, numeric ids). */
  preserveMetadata: boolean
  /** Path/volume/database backups and copies: run even when the source is unexpectedly empty. */
  allowEmptySource: boolean
  /** Containers stopped while a path/docker_volume source is copied. */
  stopContainers: string[]
  /** Docker volumes only: stop every running container that uses the volume. */
  stopVolumeContainers: boolean
  /** Optional cap in MB/s (decimal); empty = unlimited. Stored as KiB/s. */
  bandwidthLimitMbps: string
  /** Optional run time limit in minutes; empty = no limit. */
  runTimeoutMinutes: string
  /** Scheduled restore test interval in days; empty/0 = off. */
  restoreTestIntervalDays: string
  /** Optional Docker image for the disposable database restore test. */
  restoreTestImage: string
  /** Optional extra success ping URL for this backup. */
  successPingUrl: string
  enableVersioning: boolean
  versionsToKeep: number
  versionRetentionMode: "count" | "gfs"
  gfsKeepDaily: number
  gfsKeepWeekly: number
  gfsKeepMonthly: number
  enableFileRetention: boolean
  retentionMaxAge: number
  retentionMaxAgeUnit: "days" | "months"
  retentionMinKeep: number
}

export function formDataToPayload(data: BackupFormData, copyOfConfigId?: string | null) {
  const excludePatterns = data.excludePatterns.trim()
  const includePaths = data.includePaths.trim()
  const preBackupCommands = data.preBackupCommands.trim()
  const postBackupCommands = data.postBackupCommands.trim()
  const onFailureCommands = data.onFailureCommands.trim()

  if (copyOfConfigId) {
    // Copies store only destination/retention settings: the source fields are
    // placeholders and the schedule only satisfies the column (the parent
    // triggers the copy). The API ignores source fields for copies too.
    return {
      copyOfConfigId,
      name: data.name,
      sourceKind: "local" as const,
      serverId: null,
      sourceS3ProfileId: null,
      sourceGitRepoId: null,
      destinationKind: data.destinationKind,
      destinationServerId:
        data.destinationKind === "server" ? data.destinationServerId : null,
      destinationS3ProfileId:
        data.destinationKind === "s3" ? data.destinationS3ProfileId : null,
      destinationPeerId:
        data.destinationKind === "peer" ? data.destinationPeerId : null,
      sourceType: "path" as const,
      sourcePath: LINKED_COPY_SOURCE_PATH,
      destinationPath: data.destinationPath,
      schedule: LINKED_COPY_SCHEDULE,
      excludePatterns: null,
      includePaths: null,
      preBackupCommands: null,
      postBackupCommands: null,
      onFailureCommands: null,
      dbEngine: null,
      dbClient: null,
      dbContainer: null,
      dbHost: null,
      dbPort: null,
      dbUser: null,
      dbPassword: null,
      instanceBackupPassphrase: null,
      enabled: data.enabled,
      enableEncryption:
        data.destinationKind === "peer" ? true : data.enableEncryption,
      enableDedup:
        data.sourceType === "lazybackup_instance" ? false : data.enableDedup,
      deleteExtraneous: false,
      preserveMetadata: false,
      allowEmptySource: data.allowEmptySource,
      stopContainers: null,
      stopVolumeContainers: false,
      bandwidthLimitKbps: parseBandwidthLimitMbps(data.bandwidthLimitMbps),
      runTimeoutMinutes: parseRunTimeoutMinutes(data.runTimeoutMinutes),
      restoreTestIntervalDays:
        data.destinationKind === "peer"
          ? null
          : parseRestoreTestIntervalDays(data.restoreTestIntervalDays),
      restoreTestImage: (data.restoreTestImage ?? "").trim() || null,
      successPingUrl: (data.successPingUrl ?? "").trim() || null,
      enableVersioning:
        data.destinationKind === "peer" ? true : data.enableVersioning,
      versionsToKeep: data.versionsToKeep,
      versionRetentionMode: data.versionRetentionMode,
      gfsKeepDaily: data.gfsKeepDaily,
      gfsKeepWeekly: data.gfsKeepWeekly,
      gfsKeepMonthly: data.gfsKeepMonthly,
      enableFileRetention:
        data.destinationKind === "peer" ? false : data.enableFileRetention,
      retentionMaxAge: data.retentionMaxAge,
      retentionMaxAgeUnit: data.retentionMaxAgeUnit,
      retentionMinKeep: data.retentionMinKeep,
    }
  }

  return {
    name: data.name,
    sourceKind: data.sourceKind,
    serverId: data.sourceKind === "server" ? data.serverId : null,
    sourceS3ProfileId: data.sourceKind === "s3" ? data.sourceS3ProfileId : null,
    sourceGitRepoId: data.sourceKind === "git" ? data.sourceGitRepoId : null,
    destinationKind: data.destinationKind,
    destinationServerId: data.destinationKind === "server" ? data.destinationServerId : null,
    destinationS3ProfileId:
      data.destinationKind === "s3" ? data.destinationS3ProfileId : null,
    destinationPeerId: data.destinationKind === "peer" ? data.destinationPeerId : null,
    sourceType: data.sourceType,
    sourcePath:
      data.sourceType === "lazybackup_instance"
        ? "lazybackup-instance"
        : data.sourceType === "git_repo"
          ? "git-mirror"
          : data.sourcePath,
    destinationPath: data.destinationPath,
    schedule: data.schedule,
    excludePatterns:
      data.sourceType === "lazybackup_instance" || data.sourceType === "git_repo"
        ? null
        : data.sourceType === "database"
          ? undefined
          : excludePatterns || null,
    includePaths:
      data.sourceType === "path" &&
      (data.sourceKind === "local" || data.sourceKind === "server")
        ? includePaths || null
        : null,
    preBackupCommands:
      data.sourceType === "lazybackup_instance"
        ? null
        : data.sourceKind === "s3" || data.sourceKind === "git"
          ? undefined
          : preBackupCommands || null,
    postBackupCommands:
      data.sourceType === "lazybackup_instance"
        ? null
        : data.sourceKind === "s3" || data.sourceKind === "git"
          ? undefined
          : postBackupCommands || null,
    onFailureCommands:
      data.sourceType === "lazybackup_instance"
        ? null
        : data.sourceKind === "s3" || data.sourceKind === "git"
          ? undefined
          : onFailureCommands || null,
    dbEngine: data.sourceType === "database" ? data.dbEngine : null,
    dbClient: data.sourceType === "database" ? data.dbClient : null,
    dbContainer:
      data.sourceType === "database" && data.dbClient === "docker"
        ? data.dbContainer
        : null,
    dbHost: data.sourceType === "database" ? data.dbHost || "127.0.0.1" : null,
    dbPort:
      data.sourceType === "database" && data.dbPort
        ? Number(data.dbPort)
        : null,
    dbUser: data.sourceType === "database" ? data.dbUser : null,
    dbPassword: data.sourceType === "database" ? data.dbPassword : null,
    instanceBackupPassphrase:
      data.sourceType === "lazybackup_instance"
        ? data.instanceBackupPassphrase.trim()
          ? data.instanceBackupPassphrase
          : data.hasInstanceBackupPassphrase
            ? undefined
            : null
        : null,
    enabled: data.enabled,
    enableEncryption:
      data.sourceType === "lazybackup_instance"
        ? false
        : data.destinationKind === "peer"
          ? true
          : data.enableEncryption,
    enableDedup:
      data.sourceType === "lazybackup_instance" ? false : data.enableDedup,
    deleteExtraneous:
      data.sourceType === "path" &&
      data.sourceKind !== "s3" &&
      data.sourceKind !== "git" &&
      data.destinationKind !== "s3" &&
      data.destinationKind !== "peer" &&
      !data.enableEncryption &&
      !data.enableDedup &&
      data.deleteExtraneous,
    preserveMetadata:
      data.preserveMetadata &&
      preserveMetadataCombinationIssue({
        sourceType: data.sourceType,
        sourceKind: data.sourceKind,
        destinationKind: data.destinationKind,
        enableDedup: data.enableDedup,
        enableEncryption:
          data.destinationKind === "peer" ? true : data.enableEncryption,
      }) === null,
    allowEmptySource:
      (data.sourceType === "path" ||
        data.sourceType === "docker_volume" ||
        data.sourceType === "database") &&
      data.allowEmptySource,
    stopContainers:
      (data.sourceKind === "local" || data.sourceKind === "server") &&
      (data.sourceType === "path" || data.sourceType === "docker_volume") &&
      (data.stopContainers ?? []).length > 0
        ? [
            ...new Set(
              (data.stopContainers ?? []).map((name) => name.trim()).filter(Boolean)
            ),
          ]
        : null,
    stopVolumeContainers:
      (data.sourceKind === "local" || data.sourceKind === "server") &&
      data.sourceType === "docker_volume" &&
      data.stopVolumeContainers,
    bandwidthLimitKbps: parseBandwidthLimitMbps(data.bandwidthLimitMbps),
    runTimeoutMinutes: parseRunTimeoutMinutes(data.runTimeoutMinutes),
    restoreTestIntervalDays:
      data.destinationKind === "peer"
        ? null
        : parseRestoreTestIntervalDays(data.restoreTestIntervalDays),
    restoreTestImage: (data.restoreTestImage ?? "").trim() || null,
    successPingUrl: (data.successPingUrl ?? "").trim() || null,
    enableVersioning: data.destinationKind === "peer" ? true : data.enableVersioning,
    versionsToKeep: data.versionsToKeep,
    versionRetentionMode: data.versionRetentionMode,
    gfsKeepDaily: data.gfsKeepDaily,
    gfsKeepWeekly: data.gfsKeepWeekly,
    gfsKeepMonthly: data.gfsKeepMonthly,
    enableFileRetention: data.destinationKind === "peer" ? false : data.enableFileRetention,
    retentionMaxAge: data.retentionMaxAge,
    retentionMaxAgeUnit: data.retentionMaxAgeUnit,
    retentionMinKeep: data.retentionMinKeep,
  }
}
