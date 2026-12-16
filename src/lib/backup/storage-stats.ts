import { resolveLocalBackupPath, normalizeS3Prefix } from "@/lib/backup/destination"
import { assertLocalDestinationPath } from "@/lib/backup/local-paths"
import { toS3ProfileConfig } from "@/lib/backup/destination-prep"
import { storageDiskSpace } from "@/lib/maintenance/disk-space"
import { subscribeBackupEvents } from "@/lib/events/backup-events"
import { formatBytes } from "@/lib/utils"
import { readdir, stat } from "fs/promises"
import { join } from "path"
import { VERSION_DIR_PATTERN, compareVersionDirNames } from "@/lib/backup/version-dirs"
import { db } from "@/lib/db"
import {
  backupHistory,
  type peers,
  type s3Profiles,
  type servers,
} from "@/lib/db/schema"
import { and, desc, eq, isNotNull } from "drizzle-orm"
import * as age from "age-encryption"
import {
  CHUNK_STORE_DIR,
  PACKS_DIR,
  createLocalChunkStore,
  isChunkManifestName,
  isEncryptedIndexName,
  isSafeIndexName,
  isSafePackFileName,
  packIdFromIndexName,
  parseChunkIndex,
} from "@/lib/dedup"
import { listCatalogIndexes, readCatalogIndex } from "@/lib/peer/dedup-catalog"
import { requireDecryptIdentities } from "@/lib/crypto/keys"
import { joinS3Key, listObjectsUnderPrefix } from "@/lib/s3"
import { connectToServer } from "@/lib/ssh"
import { remotePathShellWord } from "@/lib/ssh/rsync"

export { resolveLocalBackupPath }
export { VERSION_DIR_PATTERN }

export type BackupStorageStats = {
  path: string
  exists: boolean
  totalBytes: number
  totalSize: string
  fileCount: number
  directoryCount: number
  topLevelEntries: number
  /** Filesystem holding the storage root (null when statfs is unavailable). */
  disk?: {
    freeBytes: number
    totalBytes: number
    free: string
    total: string
    /** 0–100, one decimal. */
    usedPercent: number
  } | null
  latest?: {
    name: string
    path: string
    size: string
    bytes: number
    mtime: string
  } | null
}

export type DestinationEntrySummary = {
  name: string
  type: "file" | "directory"
  bytes: number
  size: string
  fileCount: number
  directoryCount: number
  mtime: string
  isVersionDir: boolean
}

export type BackupDestinationSummary = {
  configuredPath: string
  path: string
  exists: boolean
  /** When true, destination lives on a remote server — local disk walk was skipped */
  remote?: boolean
  remoteServerName?: string | null
  /** Where the totals came from: a local disk walk or the run history. */
  source?: "walk" | "history"
  /** Some sizes fell back to the run's logical total (legacy row or path tree). */
  estimated?: boolean
  /** Non-fatal note when an optional measurement (e.g. dedup pack scan) failed. */
  warning?: string
  /** Local destination refused by the storage-root guard; nothing was walked. */
  skippedReason?: string
  totalBytes: number
  totalSize: string
  fileCount: number
  directoryCount: number
  lastModified: string | null
  truncated: boolean
  versioning: {
    enabled: boolean
    versionsToKeep: number | null
    versionCount: number
    versions: DestinationEntrySummary[]
  }
  topLevel: DestinationEntrySummary[]
  /** Present when the config has live deduplicated runs at this destination. */
  dedup?: {
    uniqueBytes: number | null
    logicalBytes: number
    /** logicalBytes / uniqueBytes when both are positive, else null. */
    ratio: number | null
    packCount: number | null
  }
}

const DEFAULT_ENTRY_LIMIT = 40

type WalkTotals = {
  /** Logical size of everything under the folder. */
  bytes: number
  /** Bytes not already counted through another hard link (same `seen` set). */
  uniqueBytes: number
  fileCount: number
  directoryCount: number
  latestMtimeMs: number
}

/**
 * Versioned path backups hard-link unchanged files between version folders
 * (rsync --link-dest). Count each inode once so totals match real disk use.
 * Returns true when `fileStat` was already counted in `seen`.
 */
export function alreadyCountedInode(
  seen: Set<string> | undefined,
  fileStat: { nlink: number; dev: number; ino: number }
): boolean {
  if (!seen || fileStat.nlink <= 1) return false
  const key = `${fileStat.dev}:${fileStat.ino}`
  if (seen.has(key)) return true
  seen.add(key)
  return false
}

async function walkTotals(dir: string, seen?: Set<string>): Promise<WalkTotals> {
  const totals: WalkTotals = {
    bytes: 0,
    uniqueBytes: 0,
    fileCount: 0,
    directoryCount: 0,
    latestMtimeMs: 0,
  }

  async function walk(current: string) {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      try {
        if (entry.isDirectory()) {
          totals.directoryCount += 1
          await walk(fullPath)
        } else if (entry.isFile()) {
          const fileStat = await stat(fullPath)
          totals.fileCount += 1
          totals.bytes += fileStat.size
          if (!alreadyCountedInode(seen, fileStat)) {
            totals.uniqueBytes += fileStat.size
          }
          if (fileStat.mtimeMs > totals.latestMtimeMs) {
            totals.latestMtimeMs = fileStat.mtimeMs
          }
        }
      } catch {
        // Skip unreadable entries
      }
    }
  }

  await walk(dir)
  return totals
}

/**
 * Recursively summarize local backup storage (destination path on the app host).
 */
export async function getBackupStorageStats(
  rootPath = process.env.BACKUP_STORAGE_PATH || "./backups"
): Promise<BackupStorageStats> {
  const result: BackupStorageStats = {
    path: rootPath,
    exists: false,
    totalBytes: 0,
    totalSize: formatBytes(0),
    fileCount: 0,
    directoryCount: 0,
    topLevelEntries: 0,
    disk: null,
    latest: null,
  }

  // Free/total of the filesystem holding the root (cheap statfs; no walk).
  try {
    const info = await storageDiskSpace({ storagePath: rootPath })
    if (info) {
      const usedPercent =
        info.totalBytes > 0
          ? Math.round(((info.totalBytes - info.freeBytes) / info.totalBytes) * 1000) / 10
          : 0
      result.disk = {
        freeBytes: info.freeBytes,
        totalBytes: info.totalBytes,
        free: formatBytes(info.freeBytes),
        total: formatBytes(info.totalBytes),
        usedPercent,
      }
    }
  } catch {
    // statfs unavailable: the card simply omits the free/total line.
  }

  let rootStat
  try {
    rootStat = await stat(rootPath)
  } catch {
    return result
  }

  if (!rootStat.isDirectory()) {
    return result
  }

  result.exists = true

  let latestMtime = 0
  let latest: BackupStorageStats["latest"] = null
  const seenInodes = new Set<string>()

  async function walk(dir: string, depth: number) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    if (depth === 0) {
      result.topLevelEntries = entries.length
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      try {
        if (entry.isDirectory()) {
          result.directoryCount += 1
          await walk(fullPath, depth + 1)
        } else if (entry.isFile()) {
          const fileStat = await stat(fullPath)
          result.fileCount += 1
          if (!alreadyCountedInode(seenInodes, fileStat)) {
            result.totalBytes += fileStat.size
          }
          if (fileStat.mtimeMs > latestMtime) {
            latestMtime = fileStat.mtimeMs
            latest = {
              name: entry.name,
              path: fullPath,
              size: formatBytes(fileStat.size),
              bytes: fileStat.size,
              mtime: fileStat.mtime.toISOString(),
            }
          }
        }
      } catch {
        // Skip unreadable entries
      }
    }
  }

  await walk(rootPath, 0)
  result.totalSize = formatBytes(result.totalBytes)
  result.latest = latest
  return result
}

/** How long a storage walk is served as fresh before a background refresh. */
export const STORAGE_STATS_TTL_MS = 5 * 60 * 1000

type StorageStatsCache = {
  value: BackupStorageStats | null
  at: number
  /** A backup finished since the last walk started; next caller waits for a fresh walk. */
  dirty: boolean
  inflight: Promise<BackupStorageStats> | null
  watching: boolean
}

type GlobalWithStorageStats = typeof globalThis & {
  __lazybackupStorageStats?: StorageStatsCache
}

// Instrumentation and route handlers can load separate module copies; share via globalThis.
function storageStatsCache(): StorageStatsCache {
  const g = globalThis as GlobalWithStorageStats
  g.__lazybackupStorageStats ??= {
    value: null,
    at: 0,
    dirty: false,
    inflight: null,
    watching: false,
  }
  return g.__lazybackupStorageStats
}

function refreshStorageStats(cache: StorageStatsCache): Promise<BackupStorageStats> {
  if (!cache.inflight) {
    cache.dirty = false
    cache.inflight = getBackupStorageStats()
      .then((value) => {
        cache.value = value
        cache.at = Date.now()
        return value
      })
      .finally(() => {
        cache.inflight = null
      })
  }
  return cache.inflight
}

/**
 * Storage totals for the dashboard without re-walking BACKUP_STORAGE_PATH on
 * every request (tens of thousands of files take seconds warm, far longer with
 * a cold inode cache). Stale results are returned at once while a background
 * walk refreshes them; after a backup finishes the next caller waits for a
 * fresh walk. Concurrent callers share one walk.
 */
export async function getCachedBackupStorageStats(
  now = Date.now()
): Promise<BackupStorageStats> {
  const cache = storageStatsCache()
  if (!cache.value || cache.dirty) {
    return refreshStorageStats(cache)
  }
  if (now - cache.at >= STORAGE_STATS_TTL_MS) {
    void refreshStorageStats(cache).catch(() => {})
  }
  return cache.value
}

export function markBackupStorageStatsDirty(): void {
  storageStatsCache().dirty = true
}

/**
 * Cached totals without ever starting a walk (metrics, cheap reads).
 * Null until a walk has finished in this process.
 */
export function peekBackupStorageStats(): BackupStorageStats | null {
  return storageStatsCache().value
}

/** Startup: walk once in the background and mark stale whenever a backup finishes. */
export function watchBackupStorageStats(): void {
  const cache = storageStatsCache()
  if (!cache.watching) {
    cache.watching = true
    subscribeBackupEvents((event) => {
      if (event.type === "backup.finished") {
        markBackupStorageStatsDirty()
        markBackupDestinationSummaryDirty(event.configId)
      }
    })
  }
  void refreshStorageStats(cache).catch(() => {})
}

/** Tests only. */
export function clearBackupStorageStatsCache(): void {
  const cache = storageStatsCache()
  cache.value = null
  cache.at = 0
  cache.dirty = false
  cache.inflight = null
}

export type BackupDestinationSummaryOptions = {
  configId?: string
  destinationPath: string
  destinationKind?: "local" | "server" | "s3" | "peer" | null
  destinationServerId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  destinationServer?: typeof servers.$inferSelect | null
  destinationS3Profile?: typeof s3Profiles.$inferSelect | null
  destinationPeer?: typeof peers.$inferSelect | null
  destinationServerName?: string | null
  destinationS3ProfileName?: string | null
  enableVersioning?: boolean | null
  versionsToKeep?: number | null
  enableDedup?: boolean | null
  entryLimit?: number
}

export type DestinationHistoryRow = {
  id?: string | null
  status?: string | null
  startTime?: Date | number | string | null
  endTime?: Date | number | string | null
  artifactPath?: string | null
  artifactSize?: number | null
  totalSize?: number | null
  configSnapshot?: string | null
  artifactRemoved?: boolean | null
}

export type DestinationSummaryDependencies = {
  loadHistoryRows?: (configId: string) => Promise<DestinationHistoryRow[]>
  measureDedupPacks?: (
    options: BackupDestinationSummaryOptions
  ) => Promise<{ bytes: number; packCount: number } | null>
  timeoutMs?: number
}

export type HistoryDestinationSummary = {
  summary: BackupDestinationSummary
  hasLiveDedupRuns: boolean
  /**
   * Sum of the dedup runs' recorded artifact sizes (manifest + packs new in
   * that run). GC/repack makes it drift, so a measured pack total replaces it.
   */
  dedupArtifactBytes: number
}

function historyTimeMs(value: Date | number | string | null | undefined): number {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 0 : value.getTime()
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

function snapshotEnableDedup(raw: unknown): boolean {
  if (!raw) return false
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
    return Boolean(
      parsed &&
        typeof parsed === "object" &&
        (parsed as { enableDedup?: unknown }).enableDedup === true
    )
  } catch {
    return false
  }
}

function artifactPathSegments(artifactPath: string): string[] {
  let rest = artifactPath
  if (/^s3:\/\//i.test(rest)) {
    rest = rest.replace(/^s3:\/\/[^/]+/i, "")
  } else if (/^peer:\/\//i.test(rest)) {
    rest = rest.replace(/^peer:\/\/[^/]+/i, "")
  }
  return rest.split(/[\\/]+/).filter(Boolean)
}

function classifyHistoryArtifactPath(artifactPath: string, configuredPath: string) {
  const segments = artifactPathSegments(artifactPath)
  const basename = segments[segments.length - 1] ?? artifactPath
  const parent = segments[segments.length - 2] ?? ""
  let versionName: string | null = null
  let versionIsSelf = false
  if (VERSION_DIR_PATTERN.test(basename)) {
    versionName = basename
    versionIsSelf = true
  } else if (parent && VERSION_DIR_PATTERN.test(parent)) {
    versionName = parent
  }
  const normalizedArtifact = artifactPath.replace(/[\\/]+$/, "")
  const normalizedConfigured = configuredPath.replace(/[\\/]+$/, "")
  const type: "file" | "directory" = versionName
    ? versionIsSelf
      ? "directory"
      : "file"
    : normalizedArtifact === normalizedConfigured
      ? "directory"
      : "file"
  return {
    basename,
    name: versionName ?? basename,
    versionName,
    type,
  }
}

/**
 * Build a destination summary from live successful history rows only (no
 * remote calls). Rows are deduplicated by artifactPath (newest start wins),
 * so unchanged-skip runs and non-versioned reuses count one stored artifact.
 */
export function summarizeDestinationFromHistory(
  rows: readonly DestinationHistoryRow[],
  options: BackupDestinationSummaryOptions
): HistoryDestinationSummary {
  const configuredPath = options.destinationPath
  const kind = options.destinationKind || "local"
  const enableVersioning = Boolean(options.enableVersioning)
  const versionsToKeep = options.versionsToKeep ?? null
  const entryLimit = options.entryLimit ?? DEFAULT_ENTRY_LIMIT

  const sorted = [...rows].sort(
    (a, b) =>
      historyTimeMs(b.startTime) - historyTimeMs(a.startTime) ||
      historyTimeMs(b.endTime) - historyTimeMs(a.endTime)
  )
  const seenPaths = new Set<string>()
  const artifacts: Array<{
    bytes: number
    estimated: boolean
    mtimeMs: number
    name: string
    type: "file" | "directory"
    versionName: string | null
  }> = []
  let dedupLogicalBytes = 0
  let dedupArtifactBytes = 0
  let hasLiveDedupRuns = false

  for (const row of sorted) {
    if (row.status != null && row.status !== "success") continue
    if (row.artifactRemoved === true) continue
    const artifactPath = row.artifactPath?.trim()
    if (!artifactPath) continue
    if (seenPaths.has(artifactPath)) continue
    seenPaths.add(artifactPath)

    const classified = classifyHistoryArtifactPath(artifactPath, configuredPath)
    const isDedupRun =
      snapshotEnableDedup(row.configSnapshot) &&
      isChunkManifestName(classified.basename)
    const bytes = row.artifactSize ?? row.totalSize ?? 0
    const mtimeMs =
      historyTimeMs(row.endTime) || historyTimeMs(row.startTime)
    artifacts.push({
      bytes,
      estimated: row.artifactSize == null,
      mtimeMs,
      name: classified.name,
      type: classified.type,
      versionName: classified.versionName,
    })
    if (isDedupRun) {
      hasLiveDedupRuns = true
      dedupLogicalBytes += row.totalSize ?? 0
      dedupArtifactBytes += bytes
    }
  }

  const versionAggregates = new Map<
    string,
    { name: string; bytes: number; fileCount: number; latestMs: number }
  >()
  const topLevel: DestinationEntrySummary[] = []
  let totalBytes = 0
  let fileCount = 0
  let estimated = false
  let latestMs = 0

  for (const artifact of artifacts) {
    totalBytes += artifact.bytes
    fileCount += 1
    if (artifact.estimated) estimated = true
    if (artifact.mtimeMs > latestMs) latestMs = artifact.mtimeMs
    if (artifact.versionName) {
      const existing = versionAggregates.get(artifact.versionName)
      if (existing) {
        existing.bytes += artifact.bytes
        existing.fileCount += 1
        if (artifact.mtimeMs > existing.latestMs) existing.latestMs = artifact.mtimeMs
      } else {
        versionAggregates.set(artifact.versionName, {
          name: artifact.versionName,
          bytes: artifact.bytes,
          fileCount: 1,
          latestMs: artifact.mtimeMs,
        })
      }
    } else {
      topLevel.push({
        name: artifact.name,
        type: artifact.type,
        bytes: artifact.bytes,
        size: formatBytes(artifact.bytes),
        fileCount: 1,
        directoryCount: 0,
        mtime: new Date(artifact.mtimeMs).toISOString(),
        isVersionDir: false,
      })
    }
  }

  const versions = [...versionAggregates.values()]
    .sort((a, b) => compareVersionDirNames(b.name, a.name))
    .map((version) => ({
      name: version.name,
      type: "directory" as const,
      bytes: version.bytes,
      size: formatBytes(version.bytes),
      fileCount: version.fileCount,
      directoryCount: 0,
      mtime: new Date(version.latestMs).toISOString(),
      isVersionDir: true,
    }))
  topLevel.sort((a, b) =>
    a.mtime === b.mtime ? b.name.localeCompare(a.name) : b.mtime.localeCompare(a.mtime)
  )

  const remote = kind !== "local"
  const serverName =
    options.destinationServerName ?? options.destinationServer?.name ?? null
  const s3Name =
    options.destinationS3ProfileName ?? options.destinationS3Profile?.name ?? null
  const remoteServerName =
    kind === "server"
      ? serverName
      : kind === "s3"
        ? s3Name
          ? `S3: ${s3Name}`
          : "S3"
        : kind === "peer"
          ? "Bro peer"
          : null

  const summary: BackupDestinationSummary = {
    configuredPath,
    path: configuredPath,
    exists: true,
    ...(remote ? { remote: true, remoteServerName } : { remote: false }),
    source: "history",
    ...(estimated ? { estimated: true } : {}),
    totalBytes,
    totalSize: formatBytes(totalBytes),
    fileCount,
    directoryCount: 0,
    lastModified: latestMs ? new Date(latestMs).toISOString() : null,
    truncated: versions.length > entryLimit || topLevel.length > entryLimit,
    versioning: {
      enabled: enableVersioning,
      versionsToKeep,
      versionCount: versions.length,
      versions: versions.slice(0, entryLimit),
    },
    topLevel: topLevel.slice(0, entryLimit),
    ...(hasLiveDedupRuns
      ? {
          dedup: {
            uniqueBytes: null,
            logicalBytes: dedupLogicalBytes,
            ratio: null,
            packCount: null,
          },
        }
      : {}),
  }

  return { summary, hasLiveDedupRuns, dedupArtifactBytes }
}

async function loadDestinationHistoryRows(
  configId: string
): Promise<DestinationHistoryRow[]> {
  return db
    .select({
      id: backupHistory.id,
      status: backupHistory.status,
      startTime: backupHistory.startTime,
      endTime: backupHistory.endTime,
      artifactPath: backupHistory.artifactPath,
      artifactSize: backupHistory.artifactSize,
      totalSize: backupHistory.totalSize,
      configSnapshot: backupHistory.configSnapshot,
      artifactRemoved: backupHistory.artifactRemoved,
    })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.configId, configId),
        eq(backupHistory.status, "success"),
        eq(backupHistory.artifactRemoved, false),
        isNotNull(backupHistory.artifactPath)
      )
    )
    .orderBy(desc(backupHistory.startTime))
}

/** How long a dedup pack measurement may take before the summary degrades. */
export const DEDUP_MEASURE_TIMEOUT_MS = 20_000

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `${label} timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`
              )
            ),
          timeoutMs
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function remoteChunkPacksPath(destinationPath: string): string {
  const base = destinationPath.replace(/\/+$/, "") || "/"
  return base === "/"
    ? `/${CHUNK_STORE_DIR}/${PACKS_DIR}`
    : `${base}/${CHUNK_STORE_DIR}/${PACKS_DIR}`
}

async function measureLocalDedupPacks(
  destinationPath: string
): Promise<{ bytes: number; packCount: number }> {
  const baseDir = assertLocalDestinationPath(destinationPath)
  const store = createLocalChunkStore({ baseDir })
  const packs = await store.listPacks()
  return {
    bytes: packs.reduce((sum, pack) => sum + pack.size, 0),
    packCount: packs.length,
  }
}

async function measureS3DedupPacks(
  options: BackupDestinationSummaryOptions
): Promise<{ bytes: number; packCount: number }> {
  if (!options.destinationS3Profile) {
    throw new Error("S3 destination profile is missing")
  }
  const profile = toS3ProfileConfig(options.destinationS3Profile)
  const base = normalizeS3Prefix(options.destinationPath)
  const prefix = joinS3Key(base, CHUNK_STORE_DIR, PACKS_DIR)
  const objects = await listObjectsUnderPrefix(profile, prefix)
  let bytes = 0
  let packCount = 0
  for (const object of objects) {
    const name = object.key.split("/").filter(Boolean).pop() ?? ""
    if (!isSafePackFileName(name)) continue
    bytes += object.size
    packCount += 1
  }
  return { bytes, packCount }
}

async function measureServerDedupPacks(
  options: BackupDestinationSummaryOptions,
  timeoutMs: number
): Promise<{ bytes: number; packCount: number }> {
  if (!options.destinationServer) {
    throw new Error("Destination server is missing")
  }
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined
  const ssh = await connectToServer(options.destinationServer, { signal })
  try {
    const packsPath = remoteChunkPacksPath(options.destinationPath)
    const dirWord = remotePathShellWord(packsPath)
    const script = [
      "set -e",
      `dir=${dirWord}`,
      'if [ -d "$dir" ]; then',
      '  cd "$dir"',
      "  for f in *.pack; do",
      '    [ -f "$f" ] || continue',
      '    wc -c < "$f"',
      "  done",
      "fi",
    ].join("\n")
    const result = await ssh.execCommand(script, { signal })
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || `exit ${result.code}`).trim()
      throw new Error(`Remote pack listing failed: ${detail}`)
    }
    let bytes = 0
    let packCount = 0
    for (const line of result.stdout.split("\n")) {
      const trimmed = line.trim()
      if (!trimmed) continue
      if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Unexpected remote pack size output: ${trimmed.slice(0, 80)}`)
      }
      bytes += Number(trimmed)
      packCount += 1
    }
    return { bytes, packCount }
  } finally {
    ssh.dispose()
  }
}

async function measurePeerDedupPacks(
  options: BackupDestinationSummaryOptions
): Promise<{ bytes: number; packCount: number } | null> {
  if (!options.destinationPeer) {
    throw new Error("Destination peer is missing")
  }
  const peerId = options.destinationPeer.id
  const base = normalizeS3Prefix(options.destinationPath)
  const indexes = await listCatalogIndexes(peerId, base)
  if (indexes.length === 0) return null
  let identities: string[] | null = null
  let bytes = 0
  let packCount = 0
  for (const info of indexes) {
    if (!isSafeIndexName(info.name)) continue
    const packId = packIdFromIndexName(info.name)
    if (!packId) continue
    const encrypted = isEncryptedIndexName(info.name)
    let raw: Uint8Array = await readCatalogIndex(peerId, base, info.name)
    if (encrypted) {
      if (!identities) identities = await requireDecryptIdentities()
      const decrypter = new age.Decrypter()
      for (const identity of identities) decrypter.addIdentity(identity)
      raw = Buffer.from((await decrypter.decrypt(raw)) as Uint8Array)
    }
    const index = parseChunkIndex(raw, {
      packId,
      encryption: encrypted ? "age" : "none",
    })
    bytes += index.packSize
    packCount += 1
  }
  return { bytes, packCount }
}

async function measureDedupPacksOnDestination(
  options: BackupDestinationSummaryOptions,
  timeoutMs: number
): Promise<{ bytes: number; packCount: number } | null> {
  const kind = options.destinationKind || "local"
  if (kind === "local") return measureLocalDedupPacks(options.destinationPath)
  if (kind === "s3") return measureS3DedupPacks(options)
  if (kind === "server") return measureServerDedupPacks(options, timeoutMs)
  if (kind === "peer") return measurePeerDedupPacks(options)
  return null
}

async function finalizeDedupSummary(
  summary: BackupDestinationSummary,
  options: BackupDestinationSummaryOptions,
  deps: DestinationSummaryDependencies,
  /** History-derived dedup bytes to swap for the measured pack total (remote only). */
  replaceHistoryDedupBytes?: number
): Promise<BackupDestinationSummary> {
  if (!summary.dedup) return summary
  const timeoutMs = deps.timeoutMs ?? DEDUP_MEASURE_TIMEOUT_MS
  try {
    const measured = await withTimeout(
      deps.measureDedupPacks
        ? deps.measureDedupPacks(options)
        : measureDedupPacksOnDestination(options, timeoutMs),
      timeoutMs,
      "Deduplicated storage pack measurement"
    )
    if (!measured) {
      summary.dedup = { ...summary.dedup, uniqueBytes: null, ratio: null, packCount: null }
      summary.warning =
        "Deduplicated storage pack sizes are not available for this destination."
      return summary
    }
    if (replaceHistoryDedupBytes !== undefined) {
      summary.totalBytes = Math.max(
        0,
        summary.totalBytes - replaceHistoryDedupBytes + measured.bytes
      )
      summary.totalSize = formatBytes(summary.totalBytes)
    }
    summary.dedup = {
      uniqueBytes: measured.bytes,
      logicalBytes: summary.dedup.logicalBytes,
      ratio:
        summary.dedup.logicalBytes > 0 && measured.bytes > 0
          ? summary.dedup.logicalBytes / measured.bytes
          : null,
      packCount: measured.packCount,
    }
  } catch (error) {
    summary.dedup = { ...summary.dedup, uniqueBytes: null, ratio: null, packCount: null }
    summary.warning = `Could not measure deduplicated storage: ${
      error instanceof Error ? error.message : String(error)
    }`
  }
  return summary
}

async function buildLocalDestinationSummary(
  options: BackupDestinationSummaryOptions
): Promise<BackupDestinationSummary> {
  const configuredPath = options.destinationPath
  const enableVersioning = Boolean(options.enableVersioning)
  const versionsToKeep = options.versionsToKeep ?? null
  const entryLimit = options.entryLimit ?? DEFAULT_ENTRY_LIMIT
  const path = resolveLocalBackupPath(configuredPath)

  const empty: BackupDestinationSummary = {
    configuredPath,
    path,
    exists: false,
    remote: false,
    source: "walk",
    totalBytes: 0,
    totalSize: formatBytes(0),
    fileCount: 0,
    directoryCount: 0,
    lastModified: null,
    truncated: false,
    versioning: {
      enabled: enableVersioning,
      versionsToKeep,
      versionCount: 0,
      versions: [],
    },
    topLevel: [],
  }

  // Never walk an arbitrary local path just because a config names it: the
  // same roots that bound local *destinations* bound this summary. A legacy or
  // hand-edited config pointing at `/` gets an empty summary, not a disk scan.
  try {
    assertLocalDestinationPath(configuredPath)
  } catch (error) {
    return {
      ...empty,
      skippedReason:
        error instanceof Error ? error.message : "Local destination is not allowed",
    }
  }

  let rootStat
  try {
    rootStat = await stat(path)
  } catch {
    return empty
  }

  if (!rootStat.isDirectory()) {
    return empty
  }

  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch {
    return empty
  }

  const topLevel: DestinationEntrySummary[] = []
  let totalBytes = 0
  let fileCount = 0
  let directoryCount = 0
  let lastModifiedMs = rootStat.mtimeMs
  const seenInodes = new Set<string>()

  for (const entry of entries) {
    const fullPath = join(path, entry.name)
    try {
      if (entry.isDirectory()) {
        const dirStat = await stat(fullPath)
        const nested = await walkTotals(fullPath, seenInodes)
        directoryCount += 1 + nested.directoryCount
        fileCount += nested.fileCount
        totalBytes += nested.uniqueBytes
        const entryMtimeMs = Math.max(dirStat.mtimeMs, nested.latestMtimeMs)
        if (entryMtimeMs > lastModifiedMs) {
          lastModifiedMs = entryMtimeMs
        }
        topLevel.push({
          name: entry.name,
          type: "directory",
          bytes: nested.bytes,
          size: formatBytes(nested.bytes),
          fileCount: nested.fileCount,
          directoryCount: nested.directoryCount,
          mtime: new Date(entryMtimeMs || dirStat.mtimeMs).toISOString(),
          isVersionDir: VERSION_DIR_PATTERN.test(entry.name),
        })
      } else if (entry.isFile()) {
        const fileStat = await stat(fullPath)
        fileCount += 1
        if (!alreadyCountedInode(seenInodes, fileStat)) {
          totalBytes += fileStat.size
        }
        if (fileStat.mtimeMs > lastModifiedMs) {
          lastModifiedMs = fileStat.mtimeMs
        }
        topLevel.push({
          name: entry.name,
          type: "file",
          bytes: fileStat.size,
          size: formatBytes(fileStat.size),
          fileCount: 1,
          directoryCount: 0,
          mtime: fileStat.mtime.toISOString(),
          isVersionDir: false,
        })
      }
    } catch {
      // Skip unreadable entries
    }
  }

  topLevel.sort((a, b) => {
    if (a.mtime === b.mtime) {
      return b.name.localeCompare(a.name)
    }
    return b.mtime.localeCompare(a.mtime)
  })

  const truncated = topLevel.length > entryLimit
  const limitedTopLevel = topLevel.slice(0, entryLimit)
  const versions = topLevel
    .filter((entry) => entry.isVersionDir)
    .sort((a, b) => compareVersionDirNames(b.name, a.name))

  return {
    configuredPath,
    path,
    exists: true,
    source: "walk",
    totalBytes,
    totalSize: formatBytes(totalBytes),
    fileCount,
    directoryCount,
    lastModified: lastModifiedMs ? new Date(lastModifiedMs).toISOString() : null,
    truncated,
    versioning: {
      enabled: enableVersioning,
      versionsToKeep,
      versionCount: versions.length,
      versions: versions.slice(0, entryLimit),
    },
    topLevel: limitedTopLevel,
  }
}

/**
 * Summarize what is currently stored at a backup config's destination.
 * Local destinations walk the disk; remote destinations (server/S3/peer)
 * derive totals from live history rows without touching the remote, then
 * optionally measure the dedup chunk packs. Dedup runs also carry unique vs
 * logical bytes.
 */
export async function getBackupDestinationSummary(
  options: BackupDestinationSummaryOptions,
  deps: DestinationSummaryDependencies = {}
): Promise<BackupDestinationSummary> {
  const kind = options.destinationKind || "local"
  const historyRows = options.configId
    ? await (deps.loadHistoryRows ?? loadDestinationHistoryRows)(options.configId)
    : []

  if (kind === "server" || kind === "s3" || kind === "peer") {
    const built = summarizeDestinationFromHistory(historyRows, options)
    return finalizeDedupSummary(built.summary, options, deps, built.dedupArtifactBytes)
  }

  const local = await buildLocalDestinationSummary(options)
  if (options.configId && historyRows.length > 0) {
    const built = summarizeDestinationFromHistory(historyRows, options)
    if (built.summary.dedup) {
      local.dedup = built.summary.dedup
      return finalizeDedupSummary(local, options, deps)
    }
  }
  return local
}

/** How long a per-backup destination summary is served fresh. */
export const DESTINATION_SUMMARY_TTL_MS = 5 * 60 * 1000

/** `?refresh=1` re-measures only when the cached entry is at least this old. */
export const DESTINATION_SUMMARY_REFRESH_MIN_AGE_MS = 60 * 1000

type DestinationSummaryCacheEntry = {
  configId: string
  signature: string
  value: BackupDestinationSummary | null
  at: number
  dirty: boolean
  /** Bumped on every dirty mark so a finishing fetch cannot clear a newer mark. */
  epoch: number
  inflight: Promise<BackupDestinationSummary> | null
}

type GlobalWithDestinationSummaryCache = typeof globalThis & {
  __lazybackupDestinationSummaryCache?: Map<string, DestinationSummaryCacheEntry>
}

// Instrumentation and route handlers can load separate module copies; share via globalThis.
function destinationSummaryCache(): Map<string, DestinationSummaryCacheEntry> {
  const g = globalThis as GlobalWithDestinationSummaryCache
  g.__lazybackupDestinationSummaryCache ??= new Map()
  return g.__lazybackupDestinationSummaryCache
}

function destinationSummarySignature(
  options: BackupDestinationSummaryOptions
): string {
  return JSON.stringify([
    options.destinationKind || "local",
    options.destinationPath,
    options.destinationServerId ?? options.destinationServer?.id ?? null,
    options.destinationS3ProfileId ?? options.destinationS3Profile?.id ?? null,
    options.destinationPeerId ?? options.destinationPeer?.id ?? null,
    Boolean(options.enableVersioning),
    Boolean(options.enableDedup),
  ])
}

function destinationSummaryCacheKey(configId: string, signature: string): string {
  return `${configId}\u0000${signature}`
}

function refreshDestinationSummary(
  entry: DestinationSummaryCacheEntry,
  options: BackupDestinationSummaryOptions,
  deps: DestinationSummaryDependencies | undefined,
  now: number
): Promise<BackupDestinationSummary> {
  if (!entry.inflight) {
    const epoch = entry.epoch
    entry.inflight = getBackupDestinationSummary(options, deps)
      .then((value) => {
        entry.value = value
        entry.at = now
        if (entry.epoch === epoch) entry.dirty = false
        return value
      })
      .finally(() => {
        entry.inflight = null
      })
  }
  return entry.inflight
}

/**
 * Cached destination summary keyed by config id + destination signature
 * (kind, path, endpoint ids, versioning, dedup). Stale results are served at
 * once while a background refresh runs; dirty entries wait for a fresh value.
 * Concurrent callers share one in-flight measurement.
 */
export async function getCachedBackupDestinationSummary(
  options: BackupDestinationSummaryOptions,
  cacheOptions: {
    now?: number
    refresh?: boolean
    deps?: DestinationSummaryDependencies
  } = {}
): Promise<BackupDestinationSummary> {
  if (!options.configId) {
    return getBackupDestinationSummary(options, cacheOptions.deps)
  }
  const now = cacheOptions.now ?? Date.now()
  const configId = options.configId
  const signature = destinationSummarySignature(options)
  const key = destinationSummaryCacheKey(configId, signature)
  const cache = destinationSummaryCache()
  let entry = cache.get(key)
  if (!entry) {
    entry = {
      configId,
      signature,
      value: null,
      at: 0,
      dirty: false,
      epoch: 0,
      inflight: null,
    }
    cache.set(key, entry)
  }
  if (!entry.value || entry.dirty) {
    return refreshDestinationSummary(entry, options, cacheOptions.deps, now)
  }
  if (
    cacheOptions.refresh &&
    entry.value &&
    now - entry.at >= DESTINATION_SUMMARY_REFRESH_MIN_AGE_MS
  ) {
    entry.dirty = true
    entry.epoch += 1
    return refreshDestinationSummary(entry, options, cacheOptions.deps, now)
  }
  if (now - entry.at >= DESTINATION_SUMMARY_TTL_MS) {
    void refreshDestinationSummary(entry, options, cacheOptions.deps, now).catch(
      () => {}
    )
  }
  return entry.value
}

/**
 * Mark cached destination summaries stale for one backup config (called on
 * backup.finished and when history/config rows are deleted). Next caller waits
 * for a fresh measurement.
 */
export function markBackupDestinationSummaryDirty(configId: string): void {
  const prefix = `${configId}\u0000`
  for (const [key, entry] of destinationSummaryCache()) {
    if (key.startsWith(prefix) || entry.configId === configId) {
      entry.dirty = true
      entry.epoch += 1
    }
  }
}

/** Tests only. */
export function clearBackupDestinationSummaryCache(): void {
  destinationSummaryCache().clear()
}
