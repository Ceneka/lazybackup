import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises"
import { tmpdir } from "os"
import { join } from "path"
import {
  DESTINATION_SUMMARY_REFRESH_MIN_AGE_MS,
  DESTINATION_SUMMARY_TTL_MS,
  clearBackupDestinationSummaryCache,
  getBackupDestinationSummary,
  getCachedBackupDestinationSummary,
  markBackupDestinationSummaryDirty,
  summarizeDestinationFromHistory,
  type BackupDestinationSummaryOptions,
  type DestinationHistoryRow,
} from "./storage-stats"

const DEDUP_SNAPSHOT = JSON.stringify({ version: 1, enableDedup: true })

describe("summarizeDestinationFromHistory", () => {
  test("dedupes by artifactPath (newest wins), excludes removed/failed rows, falls back for legacy rows", () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "old",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "/backups/app/db.sql.gz",
        artifactSize: 100,
        totalSize: 100,
      },
      {
        id: "new",
        status: "success",
        startTime: new Date("2026-08-03T10:00:00Z"),
        endTime: new Date("2026-08-03T10:01:00Z"),
        artifactPath: "/backups/app/db.sql.gz",
        artifactSize: 700,
        totalSize: 700,
      },
      {
        id: "legacy",
        status: "success",
        startTime: new Date("2026-08-02T10:00:00Z"),
        endTime: new Date("2026-08-02T10:01:00Z"),
        artifactPath: "/backups/app/legacy.sql.gz",
        artifactSize: null,
        totalSize: 300,
      },
      {
        id: "removed",
        status: "success",
        startTime: new Date("2026-08-04T10:00:00Z"),
        endTime: new Date("2026-08-04T10:01:00Z"),
        artifactPath: "/backups/app/removed.sql.gz",
        artifactSize: 50,
        totalSize: 50,
        artifactRemoved: true,
      },
      {
        id: "failed",
        status: "failed",
        startTime: new Date("2026-08-04T11:00:00Z"),
        endTime: new Date("2026-08-04T11:01:00Z"),
        artifactPath: "/backups/app/failed.sql.gz",
        artifactSize: 20,
        totalSize: 20,
      },
      {
        id: "no-path",
        status: "success",
        startTime: new Date("2026-08-04T12:00:00Z"),
        endTime: new Date("2026-08-04T12:01:00Z"),
        artifactPath: null,
        artifactSize: 10,
        totalSize: 10,
      },
    ]
    const { summary } = summarizeDestinationFromHistory(rows, {
      destinationPath: "/backups/app",
      destinationKind: "server",
      destinationServerName: "vps",
    })

    expect(summary.source).toBe("history")
    expect(summary.remote).toBe(true)
    expect(summary.remoteServerName).toBe("vps")
    expect(summary.exists).toBe(true)
    expect(summary.totalBytes).toBe(1000)
    expect(summary.fileCount).toBe(2)
    expect(summary.estimated).toBe(true)
    expect(summary.lastModified).toBe("2026-08-03T10:01:00.000Z")
    expect(summary.topLevel.map((entry) => entry.name)).toEqual([
      "db.sql.gz",
      "legacy.sql.gz",
    ])
    expect(summary.topLevel[0]?.bytes).toBe(700)
    expect(summary.topLevel[1]?.bytes).toBe(300)
    expect(summary.versioning.versionCount).toBe(0)
  })

  test("groups version folders extracted from the artifact path and lists non-versioned artifacts", () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "v1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "/backups/app/2026-08-01_10-00-00/db.sql.gz",
        artifactSize: 100,
        totalSize: 100,
      },
      {
        id: "v2",
        status: "success",
        startTime: new Date("2026-08-02T10:00:00Z"),
        endTime: new Date("2026-08-02T10:01:00Z"),
        artifactPath: "/backups/app/2026-08-02_10-00-00/app.tar.gz",
        artifactSize: 200,
        totalSize: 200,
      },
      {
        id: "root",
        status: "success",
        startTime: new Date("2026-08-03T10:00:00Z"),
        endTime: new Date("2026-08-03T10:01:00Z"),
        artifactPath: "s3://bucket/app/loose.sql.gz",
        artifactSize: 50,
        totalSize: 50,
      },
    ]
    const { summary } = summarizeDestinationFromHistory(rows, {
      destinationPath: "/backups/app",
      destinationKind: "s3",
      destinationS3ProfileName: "R2",
      enableVersioning: true,
      versionsToKeep: 5,
    })

    expect(summary.remoteServerName).toBe("S3: R2")
    expect(summary.totalBytes).toBe(350)
    expect(summary.versioning.versionCount).toBe(2)
    expect(summary.versioning.versions.map((entry) => entry.name)).toEqual([
      "2026-08-02_10-00-00",
      "2026-08-01_10-00-00",
    ])
    expect(summary.versioning.versions[0]?.bytes).toBe(200)
    expect(summary.versioning.versions[0]?.isVersionDir).toBe(true)
    expect(summary.topLevel.map((entry) => entry.name)).toEqual(["loose.sql.gz"])
    expect(summary.estimated).toBeUndefined()
  })

  test("path tree artifacts inside a version folder are marked as directories", () => {
    const { summary } = summarizeDestinationFromHistory(
      [
        {
          id: "tree",
          status: "success",
          startTime: new Date("2026-08-01T10:00:00Z"),
          endTime: new Date("2026-08-01T10:01:00Z"),
          artifactPath: "/backups/app/2026-08-01_10-00-00",
          artifactSize: null,
          totalSize: 4096,
        },
      ],
      { destinationPath: "/backups/app", destinationKind: "server" }
    )
    expect(summary.versioning.versions[0]).toMatchObject({
      name: "2026-08-01_10-00-00",
      type: "directory",
      bytes: 4096,
      fileCount: 1,
    })
    expect(summary.estimated).toBe(true)
  })
})

describe("getBackupDestinationSummary remote history + dedup", () => {
  const baseOptions: BackupDestinationSummaryOptions = {
    configId: "cfg-dedup",
    destinationPath: "/srv/backups/app",
    destinationKind: "server",
    destinationServerId: "srv-1",
    destinationServerName: "vps",
  }

  test("computes logical bytes from live dedup rows and unique bytes from the injected pack source", async () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "d1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "/srv/backups/app/2026-08-01_10-00-00/app.tar.gz.chunks.json",
        artifactSize: 250,
        totalSize: 2000,
        configSnapshot: DEDUP_SNAPSHOT,
      },
      {
        id: "d2",
        status: "success",
        startTime: new Date("2026-08-02T10:00:00Z"),
        endTime: new Date("2026-08-02T10:01:00Z"),
        artifactPath: "/srv/backups/app/2026-08-02_10-00-00/app.tar.gz.chunks.json",
        artifactSize: 400,
        totalSize: 1000,
        configSnapshot: DEDUP_SNAPSHOT,
      },
    ]
    let measuredWith: BackupDestinationSummaryOptions | null = null
    const summary = await getBackupDestinationSummary(baseOptions, {
      loadHistoryRows: async () => rows,
      measureDedupPacks: async (options) => {
        measuredWith = options
        return { bytes: 300, packCount: 2 }
      },
    })

    expect(measuredWith?.destinationKind).toBe("server")
    expect(measuredWith?.destinationPath).toBe("/srv/backups/app")
    // Measured packs replace the per-run dedup sizes (GC/repack make those drift).
    expect(summary.totalBytes).toBe(300)
    expect(summary.dedup).toEqual({
      uniqueBytes: 300,
      logicalBytes: 3000,
      ratio: 10,
      packCount: 2,
    })
    expect(summary.warning).toBeUndefined()
  })

  test("keeps the history totals and warns when the dedup pack measurement fails", async () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "d1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "/srv/backups/app/app.tar.gz.chunks.json",
        artifactSize: 120,
        totalSize: 900,
        configSnapshot: DEDUP_SNAPSHOT,
      },
    ]
    const summary = await getBackupDestinationSummary(baseOptions, {
      loadHistoryRows: async () => rows,
      measureDedupPacks: async () => {
        throw new Error("ssh exploded")
      },
    })

    expect(summary.totalBytes).toBe(120)
    expect(summary.dedup).toEqual({
      uniqueBytes: null,
      logicalBytes: 900,
      ratio: null,
      packCount: null,
    })
    expect(summary.warning).toContain("ssh exploded")
  })

  test("peer catalog unavailable returns null unique bytes with a warning", async () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "p1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "peer://peer-1/app/2026-08-01_10-00-00/app.tar.gz.chunks.json",
        artifactSize: 100,
        totalSize: 800,
        configSnapshot: DEDUP_SNAPSHOT,
      },
    ]
    const summary = await getBackupDestinationSummary(
      { ...baseOptions, destinationKind: "peer", destinationPeerId: "peer-1" },
      {
        loadHistoryRows: async () => rows,
        measureDedupPacks: async () => null,
      }
    )
    expect(summary.dedup?.uniqueBytes).toBeNull()
    expect(summary.dedup?.logicalBytes).toBe(800)
    expect(summary.warning).toBeDefined()
  })
})

describe("getBackupDestinationSummary remote dedup totals", () => {
  test("measured pack bytes replace the per-run dedup sizes in the total", async () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "d1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "s3://bucket/app/2026-08-01_10-00-00/app.tar.gz.chunks.json",
        artifactSize: 400,
        totalSize: 1000,
        configSnapshot: DEDUP_SNAPSHOT,
      },
      {
        id: "d2",
        status: "success",
        startTime: new Date("2026-08-02T10:00:00Z"),
        endTime: new Date("2026-08-02T10:01:00Z"),
        artifactPath: "s3://bucket/app/2026-08-02_10-00-00/app.tar.gz.chunks.json",
        artifactSize: 50,
        totalSize: 1000,
        configSnapshot: DEDUP_SNAPSHOT,
      },
      {
        id: "plain",
        status: "success",
        startTime: new Date("2026-07-01T10:00:00Z"),
        endTime: new Date("2026-07-01T10:01:00Z"),
        artifactPath: "s3://bucket/app/2026-07-01_10-00-00/app.tar.gz",
        artifactSize: 70,
        totalSize: 70,
      },
    ]
    const summary = await getBackupDestinationSummary(
      {
        configId: "cfg-s3-dedup",
        destinationPath: "app",
        destinationKind: "s3",
        destinationS3ProfileId: "s3-1",
      },
      {
        loadHistoryRows: async () => rows,
        measureDedupPacks: async () => ({ bytes: 300, packCount: 1 }),
      }
    )
    expect(summary.totalBytes).toBe(370)
    expect(summary.dedup?.uniqueBytes).toBe(300)
    expect(summary.dedup?.logicalBytes).toBe(2000)
  })
})

describe("getBackupDestinationSummary local dedup pack scan", () => {
  let root: string
  const previousRoot = process.env.BACKUP_STORAGE_PATH

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "lb-summary-local-dedup-"))
    process.env.BACKUP_STORAGE_PATH = root
    const packs = join(root, ".lazybackup-chunks", "packs")
    await mkdir(packs, { recursive: true })
    await writeFile(join(packs, `${"a".repeat(64)}.pack`), Buffer.alloc(100))
    await writeFile(join(packs, `${"b".repeat(64)}.pack`), Buffer.alloc(50))
  })

  afterEach(async () => {
    if (previousRoot === undefined) delete process.env.BACKUP_STORAGE_PATH
    else process.env.BACKUP_STORAGE_PATH = previousRoot
    await rm(root, { recursive: true, force: true })
  })

  test("walks local disk and reports pack bytes as unique bytes", async () => {
    const rows: DestinationHistoryRow[] = [
      {
        id: "local-dedup",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: join(root, "app.tar.gz.chunks.json"),
        artifactSize: 10,
        totalSize: 500,
        configSnapshot: DEDUP_SNAPSHOT,
      },
    ]
    const summary = await getBackupDestinationSummary(
      {
        configId: "cfg-local",
        destinationPath: root,
        destinationKind: "local",
      },
      { loadHistoryRows: async () => rows }
    )
    expect(summary.source).toBe("walk")
    expect(summary.totalBytes).toBe(150)
    expect(summary.dedup).toEqual({
      uniqueBytes: 150,
      logicalBytes: 500,
      ratio: 500 / 150,
      packCount: 2,
    })
  })
})

describe("getCachedBackupDestinationSummary", () => {
  const options: BackupDestinationSummaryOptions = {
    configId: "cfg-cache",
    destinationPath: "/srv/app",
    destinationKind: "server",
    destinationServerId: "srv-1",
  }
  let rows: DestinationHistoryRow[]
  let calls: number
  let deps: {
    loadHistoryRows: (configId: string) => Promise<DestinationHistoryRow[]>
  }

  function setSize(bytes: number) {
    rows = [
      {
        id: "r1",
        status: "success",
        startTime: new Date("2026-08-01T10:00:00Z"),
        endTime: new Date("2026-08-01T10:01:00Z"),
        artifactPath: "/srv/app/db.sql.gz",
        artifactSize: bytes,
        totalSize: bytes,
      },
    ]
  }

  beforeEach(() => {
    clearBackupDestinationSummaryCache()
    calls = 0
    setSize(100)
    deps = {
      loadHistoryRows: async () => {
        calls += 1
        return rows
      },
    }
  })

  afterEach(() => {
    clearBackupDestinationSummaryCache()
  })

  test("serves a cached entry within the TTL without re-querying", async () => {
    const first = await getCachedBackupDestinationSummary(options, {
      now: 1_000,
      deps,
    })
    expect(first.totalBytes).toBe(100)
    setSize(200)
    const second = await getCachedBackupDestinationSummary(options, {
      now: 2_000,
      deps,
    })
    expect(second.totalBytes).toBe(100)
    expect(calls).toBe(1)
  })

  test("marks dirty then waits for a fresh measurement, deduplicating concurrent callers", async () => {
    await getCachedBackupDestinationSummary(options, { now: 1_000, deps })
    setSize(200)
    markBackupDestinationSummaryDirty("cfg-cache")
    const [a, b] = await Promise.all([
      getCachedBackupDestinationSummary(options, { now: 2_000, deps }),
      getCachedBackupDestinationSummary(options, { now: 2_000, deps }),
    ])
    expect(a.totalBytes).toBe(200)
    expect(b).toBe(a)
    expect(calls).toBe(2)
  })

  test("returns stale data and refreshes in the background after the TTL", async () => {
    await getCachedBackupDestinationSummary(options, { now: 1_000, deps })
    setSize(300)
    const staleAt = 1_000 + DESTINATION_SUMMARY_TTL_MS + 1
    const stale = await getCachedBackupDestinationSummary(options, {
      now: staleAt,
      deps,
    })
    expect(stale.totalBytes).toBe(100)

    let refreshed = 100
    for (let i = 0; i < 50 && refreshed === 100; i += 1) {
      await Bun.sleep(10)
      const value = await getCachedBackupDestinationSummary(options, {
        now: staleAt + 1,
        deps,
      })
      refreshed = value.totalBytes
    }
    expect(refreshed).toBe(300)
    expect(calls).toBe(2)
  })

  test("refresh=1 only forces a re-measurement once the entry is at least 60 s old", async () => {
    await getCachedBackupDestinationSummary(options, { now: 1_000, deps })
    setSize(400)
    const tooSoon = await getCachedBackupDestinationSummary(options, {
      now: 1_000 + DESTINATION_SUMMARY_REFRESH_MIN_AGE_MS - 1,
      refresh: true,
      deps,
    })
    expect(tooSoon.totalBytes).toBe(100)
    expect(calls).toBe(1)

    const forced = await getCachedBackupDestinationSummary(options, {
      now: 1_000 + DESTINATION_SUMMARY_REFRESH_MIN_AGE_MS,
      refresh: true,
      deps,
    })
    expect(forced.totalBytes).toBe(400)
    expect(calls).toBe(2)
  })
})
