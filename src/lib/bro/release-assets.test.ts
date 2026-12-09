import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Drift guard: every LazyBro download link in the repo must name an asset that
 * the release step of `publish-lazybro.yml` actually uploads. Renaming an
 * asset in the workflow without updating the links fails this test.
 */

const ROOT = resolve(import.meta.dir, "../../..")
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8")

/** Asset names under the `files:` list of the "Publish LazyBro release" step. */
function publishedReleaseAssets(workflow: string): string[] {
  const lines = workflow.split("\n")
  const step = lines.findIndex((line) => line.includes("name: Publish LazyBro release"))
  if (step === -1) throw new Error("publish-lazybro.yml: no 'Publish LazyBro release' step")
  const filesAt = lines.findIndex(
    (line, i) => i > step && /^\s*files:\s*\|\s*$/.test(line)
  )
  if (filesAt === -1) throw new Error("publish-lazybro.yml: release step has no files: list")
  const names: string[] = []
  for (const line of lines.slice(filesAt + 1)) {
    const match = /^\s*bro\/dist\/(\S+)\s*$/.exec(line)
    if (!match) break
    names.push(match[1])
  }
  return names
}

/** Names of every `releases/download/lazybro/<name>` URL in a source text. */
function referencedReleaseAssets(text: string): string[] {
  const pattern = /releases\/download\/lazybro\/([A-Za-z0-9._-]+)/g
  return [...text.matchAll(pattern)].map((m) => m[1])
}

/**
 * The Docker test image excludes `landing/` (.dockerignore), so the landing
 * checks only run where the landing site is checked out (CI `test`, local).
 */
const HAS_LANDING = existsSync(resolve(ROOT, "landing/src"))
const needsFile = (file: string) => !file.startsWith("landing/") || HAS_LANDING

const PUBLISHED = publishedReleaseAssets(read(".github/workflows/publish-lazybro.yml"))

const SCANNED_FILES = [
  "src/lib/bro/download-links.ts",
  "landing/src/components/landing/bro/downloads.ts",
  "landing/src/components/landing/features-data.tsx",
  "landing/src/components/landing/bro/download-picker.tsx",
  "bro/README.md",
] as const

describe("LazyBro release assets", () => {
  test("the workflow publishes the desktop app and CLI names", () => {
    expect(PUBLISHED).toEqual(
      expect.arrayContaining([
        "LazyBro-setup-windows-x64.exe",
        "LazyBro-macos-arm64.dmg",
        "LazyBro-macos-x64.dmg",
        "LazyBro-linux-x64.AppImage",
        "LazyBro-linux-x64.deb",
        "lazybro-linux-x64",
        "lazybro-linux-arm64",
        "lazybro-darwin-arm64",
        "lazybro-darwin-x64",
        "lazybro-windows-x64.exe",
        "SHA256SUMS",
      ])
    )
  })

  for (const file of SCANNED_FILES) {
    test.skipIf(!needsFile(file))(`every release URL in ${file} is a published asset`, () => {
      const names = referencedReleaseAssets(read(file))
      for (const name of names) {
        expect(PUBLISHED).toContain(name)
      }
    })
  }

  test.skipIf(!HAS_LANDING)("every file: name in landing downloads.ts is a published asset", () => {
    const text = read("landing/src/components/landing/bro/downloads.ts")
    const files = [...text.matchAll(/file:\s*"([^"]+)"/g)].map((m) => m[1])
    expect(files.length).toBeGreaterThan(0)
    for (const name of files) {
      expect(PUBLISHED).toContain(name)
    }
  })

  test("the scan actually finds the links it is meant to guard", () => {
    expect(referencedReleaseAssets(read("src/lib/bro/download-links.ts")).length).toBeGreaterThan(0)
    expect(referencedReleaseAssets(read("bro/README.md")).length).toBeGreaterThan(0)
  })
})
