import { describe, expect, test } from "bun:test"
import {
  artifactDamageSummary,
  artifactDamageTooltip,
  damageChunkTotals,
  damagedRunCount,
  describeVerifyKind,
  describeVerifyProgress,
  describeVerifyStatus,
  formatVerifyTrigger,
  isDedupVerifyDestinationSupported,
  isRepairableDamage,
  isRepairRunResult,
  issuePlainLabel,
  verifyPayloadOf,
  type VerifyResultPayload,
} from "./dedup-verify-view"

const baseResult: VerifyResultPayload = {
  destinationKind: "local",
  checkedAt: "2026-01-01T00:00:00.000Z",
  expectedManifests: 1,
  ignoredHistoryRuns: 0,
  ok: false,
  readData: true,
  label: "/backups",
  manifests: { count: 1, references: 2 },
  indexes: { count: 1 },
  packs: { count: 1, bytes: 100, orphans: 0 },
  chunks: { live: 2, missing: 0 },
  issues: [],
  errorCount: 1,
  warningCount: 0,
  damage: {
    packs: ["abc"],
    indexes: [],
    truncated: false,
    manifests: [{ relPath: "a.chunks.json", missingChunks: 0, damagedChunks: 1 }],
  },
}

describe("dedup verify view helpers", () => {
  test("kind, status and trigger labels", () => {
    expect(describeVerifyKind("verify", false)).toBe("Quick check")
    expect(describeVerifyKind("verify", true)).toBe("Deep check")
    expect(describeVerifyKind("repair", false)).toBe("Repair")
    expect(describeVerifyStatus("problems")).toBe("Problems found")
    expect(formatVerifyTrigger("session")).toBe("Web UI")
    expect(formatVerifyTrigger("after-run")).toBe("Automatic after a backup")
    expect(formatVerifyTrigger("my-token")).toBe('API token "my-token"')
    expect(formatVerifyTrigger(null)).toBe("Unknown")
  })

  test("result payload extraction and repair detection", () => {
    const repair = { repair: {} as never, verify: baseResult }
    expect(isRepairRunResult(baseResult)).toBe(false)
    expect(isRepairRunResult(repair)).toBe(true)
    expect(verifyPayloadOf(baseResult)).toBe(baseResult)
    expect(verifyPayloadOf(repair)).toBe(baseResult)
    expect(verifyPayloadOf(null)).toBeNull()
  })

  test("repairable damage and manifest totals", () => {
    expect(isRepairableDamage(baseResult.damage)).toBe(true)
    expect(
      isRepairableDamage({ ...baseResult.damage, packs: [], indexes: [] })
    ).toBe(false)
    expect(isRepairableDamage(null)).toBe(false)
    expect(damagedRunCount(baseResult.damage)).toBe(1)
    expect(damageChunkTotals(baseResult.damage)).toEqual({
      missing: 0,
      damaged: 1,
    })
  })

  test("progress labels and percent are clamped", () => {
    expect(
      describeVerifyProgress("data", {
        phase: "data",
        packsDone: 1,
        packsTotal: 4,
        bytesDone: 10,
        bytesTotal: 40,
      })
    ).toEqual({ title: "Reading every pack and checking chunks", percent: 25 })
    expect(
      describeVerifyProgress("waiting for backup", null)
    ).toEqual({ title: "Waiting for the running backup to finish", percent: null })
    expect(
      describeVerifyProgress("weird", {
        phase: "metadata",
        packsDone: 9,
        packsTotal: 3,
        bytesDone: 0,
        bytesTotal: 0,
      }).percent
    ).toBe(100)
  })

  test("issue plain labels", () => {
    expect(issuePlainLabel("pack-corrupt")).toBe("Pack is damaged")
    expect(issuePlainLabel("something-new")).toBe("Problem")
  })

  test("artifact damage copy", () => {
    expect(artifactDamageSummary({ missingChunks: 2, damagedChunks: 1 })).toBe(
      "2 chunks missing and 1 chunk damaged"
    )
    expect(artifactDamageSummary({ missingChunks: 0, damagedChunks: 0 })).toBe(
      "its backup record is missing or unreadable"
    )
    const damage = {
      missingChunks: 1,
      damagedChunks: 0,
      verifyRunId: "v1",
      detectedAt: "2026-01-01T00:00:00.000Z",
    }
    expect(artifactDamageTooltip(damage)).toContain("1 chunk missing")
    expect(artifactDamageTooltip(damage)).toContain("Repair")
  })

  test("all destination kinds, including peer, are supported", () => {
    expect(isDedupVerifyDestinationSupported("peer")).toBe(true)
    expect(isDedupVerifyDestinationSupported("local")).toBe(true)
    expect(isDedupVerifyDestinationSupported("server")).toBe(true)
    expect(isDedupVerifyDestinationSupported("s3")).toBe(true)
    expect(isDedupVerifyDestinationSupported(null)).toBe(true)
    expect(issuePlainLabel("peer-pack-missing")).toContain("friend")
    expect(issuePlainLabel("peer-read-error")).toContain("friend")
  })
})
