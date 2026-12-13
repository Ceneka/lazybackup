import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { link, mkdir, mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import {
  STORAGE_STATS_TTL_MS,
  VERSION_DIR_PATTERN,
  alreadyCountedInode,
  clearBackupStorageStatsCache,
  getBackupDestinationSummary,
  getBackupStorageStats,
  getCachedBackupStorageStats,
  markBackupStorageStatsDirty,
  peekBackupStorageStats,
  resolveLocalBackupPath,
} from "./storage-stats"

describe("VERSION_DIR_PATTERN", () => {
  test("matches version folder names", () => {
    expect(VERSION_DIR_PATTERN.test("2026-08-07_23-15-01")).toBe(true)
    expect(VERSION_DIR_PATTERN.test("2026-08-07_23-15-01-2")).toBe(true)
    expect(VERSION_DIR_PATTERN.test("2026-08-07_23-15-01-10")).toBe(true)
    expect(VERSION_DIR_PATTERN.test("backup")).toBe(false)
    expect(VERSION_DIR_PATTERN.test("2026-08-07")).toBe(false)
  })
})

describe("resolveLocalBackupPath", () => {
  test("resolves absolute paths unchanged", () => {
    expect(resolveLocalBackupPath("/backups/mysite")).toBe("/backups/mysite")
  })

  test("resolves relative paths", () => {
    const resolved = resolveLocalBackupPath("backups/mysite")
    expect(resolved.startsWith("/")).toBe(true)
    expect(resolved.endsWith("backups/mysite")).toBe(true)
  })
})

describe("getCachedBackupStorageStats", () => {
  let root: string
  const previousRoot = process.env.BACKUP_STORAGE_PATH

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lb-storage-stats-"))
    await writeFile(join(root, "a.txt"), "a")
    process.env.BACKUP_STORAGE_PATH = root
    clearBackupStorageStatsCache()
  })

  afterEach(async () => {
    clearBackupStorageStatsCache()
    if (previousRoot === undefined) delete process.env.BACKUP_STORAGE_PATH
    else process.env.BACKUP_STORAGE_PATH = previousRoot
    await rm(root, { recursive: true, force: true })
  })

  test("serves the cached walk within the TTL", async () => {
    expect((await getCachedBackupStorageStats()).fileCount).toBe(1)
    await writeFile(join(root, "b.txt"), "b")
    expect((await getCachedBackupStorageStats()).fileCount).toBe(1)
  })

  test("re-walks after a backup marks the cache dirty", async () => {
    await getCachedBackupStorageStats()
    await writeFile(join(root, "b.txt"), "b")
    markBackupStorageStatsDirty()
    expect((await getCachedBackupStorageStats()).fileCount).toBe(2)
  })

  test("returns stale stats at once and refreshes in the background", async () => {
    await getCachedBackupStorageStats()
    await writeFile(join(root, "b.txt"), "b")
    const later = Date.now() + STORAGE_STATS_TTL_MS + 1
    expect((await getCachedBackupStorageStats(later)).fileCount).toBe(1)

    let fileCount = 1
    for (let i = 0; i < 50 && fileCount === 1; i++) {
      await Bun.sleep(10)
      fileCount = (await getCachedBackupStorageStats()).fileCount
    }
    expect(fileCount).toBe(2)
  })

  test("concurrent callers share one walk", async () => {
    const [a, b] = await Promise.all([
      getCachedBackupStorageStats(),
      getCachedBackupStorageStats(),
    ])
    expect(a).toBe(b)
  })

  test("peek never walks and only returns a finished walk", async () => {
    expect(peekBackupStorageStats()).toBeNull()
    const walk = await getCachedBackupStorageStats()
    expect(peekBackupStorageStats()).toBe(walk)
    markBackupStorageStatsDirty()
    // Dirty still serves the last value to cheap readers; only a real caller waits.
    expect(peekBackupStorageStats()).toBe(walk)
  })
})

describe("getBackupDestinationSummary local root guard", () => {
  const previousRoot = process.env.BACKUP_STORAGE_PATH

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.BACKUP_STORAGE_PATH
    else process.env.BACKUP_STORAGE_PATH = previousRoot
  })

  test("refuses to walk a local destination outside BACKUP_STORAGE_PATH", async () => {
    process.env.BACKUP_STORAGE_PATH = "/backups"
    const summary = await getBackupDestinationSummary({
      destinationPath: "/",
      destinationKind: "local",
    })

    expect(summary.path).toBe("/")
    expect(summary.exists).toBe(false)
    expect(summary.fileCount).toBe(0)
    expect(summary.totalBytes).toBe(0)
    expect(summary.topLevel).toEqual([])
    expect(summary.skippedReason).toMatch(/BACKUP_STORAGE_PATH/)
  })

  test("ALLOW_ARBITRARY_LOCAL_PATHS still permits the walk", async () => {
    const root = await mkdtemp(join(tmpdir(), "lb-summary-allow-"))
    const previousAllow = process.env.ALLOW_ARBITRARY_LOCAL_PATHS
    process.env.BACKUP_STORAGE_PATH = "/backups"
    process.env.ALLOW_ARBITRARY_LOCAL_PATHS = "true"
    await writeFile(join(root, "f.txt"), "x")
    try {
      const summary = await getBackupDestinationSummary({
        destinationPath: root,
        destinationKind: "local",
      })
      expect(summary.exists).toBe(true)
      expect(summary.fileCount).toBe(1)
      expect(summary.skippedReason).toBeUndefined()
    } finally {
      if (previousAllow === undefined) delete process.env.ALLOW_ARBITRARY_LOCAL_PATHS
      else process.env.ALLOW_ARBITRARY_LOCAL_PATHS = previousAllow
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("hard-linked versions", () => {
  let root: string
  const previousRoot = process.env.BACKUP_STORAGE_PATH

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lb-hardlink-"))
    process.env.BACKUP_STORAGE_PATH = root
    await mkdir(join(root, "2026-08-07_10-00-00"))
    await mkdir(join(root, "2026-08-08_10-00-00"))
    await writeFile(join(root, "2026-08-07_10-00-00", "big.bin"), Buffer.alloc(1000))
    await link(
      join(root, "2026-08-07_10-00-00", "big.bin"),
      join(root, "2026-08-08_10-00-00", "big.bin")
    )
    await writeFile(join(root, "2026-08-08_10-00-00", "new.txt"), "12345")
  })

  afterEach(async () => {
    if (previousRoot === undefined) delete process.env.BACKUP_STORAGE_PATH
    else process.env.BACKUP_STORAGE_PATH = previousRoot
    await rm(root, { recursive: true, force: true })
  })

  test("alreadyCountedInode ignores single-link files", () => {
    const seen = new Set<string>()
    expect(alreadyCountedInode(seen, { nlink: 1, dev: 1, ino: 5 })).toBe(false)
    expect(alreadyCountedInode(seen, { nlink: 1, dev: 1, ino: 5 })).toBe(false)
    expect(alreadyCountedInode(seen, { nlink: 2, dev: 1, ino: 6 })).toBe(false)
    expect(alreadyCountedInode(seen, { nlink: 2, dev: 1, ino: 6 })).toBe(true)
  })

  test("destination summary counts a shared file once", async () => {
    const summary = await getBackupDestinationSummary({
      destinationPath: root,
      destinationKind: "local",
      enableVersioning: true,
      versionsToKeep: 5,
    })
    expect(summary.totalBytes).toBe(1005)
    expect(summary.fileCount).toBe(3)
  })

  test("global storage stats count a shared file once", async () => {
    const stats = await getBackupStorageStats(root)
    expect(stats.totalBytes).toBe(1005)
    expect(stats.fileCount).toBe(3)
  })
})
