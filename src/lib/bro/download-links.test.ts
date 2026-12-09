import { describe, expect, test } from "bun:test"
import {
  LAZYBRO_APP_DOWNLOADS,
  LAZYBRO_CLI_DOWNLOADS,
  LAZYBRO_DOWNLOADS,
  LAZYBRO_RELEASE_URL,
} from "./download-links"

const BASE = "https://github.com/Ceneka/lazybackup/releases/download/lazybro/"

describe("LazyBro download links", () => {
  test("points at the floating lazybro release", () => {
    expect(LAZYBRO_RELEASE_URL).toBe(
      "https://github.com/Ceneka/lazybackup/releases/tag/lazybro"
    )
  })

  test("desktop app downloads come first and are the installers", () => {
    expect(LAZYBRO_APP_DOWNLOADS.map((d) => d.id)).toEqual([
      "windows-app",
      "macos-arm64-app",
      "macos-x64-app",
      "linux-x64-app",
      "linux-x64-deb",
    ])
    expect(LAZYBRO_DOWNLOADS.slice(0, 5)).toEqual([...LAZYBRO_APP_DOWNLOADS])
    expect(LAZYBRO_APP_DOWNLOADS.map((d) => d.url.slice(BASE.length))).toEqual([
      "LazyBro-setup-windows-x64.exe",
      "LazyBro-macos-arm64.dmg",
      "LazyBro-macos-x64.dmg",
      "LazyBro-linux-x64.AppImage",
      "LazyBro-linux-x64.deb",
    ])
  })

  test("command-line binaries are kept as the secondary set", () => {
    expect(LAZYBRO_CLI_DOWNLOADS.map((d) => d.id)).toEqual([
      "windows-x64-cli",
      "linux-x64-cli",
      "linux-arm64-cli",
      "darwin-arm64-cli",
      "darwin-x64-cli",
    ])
    for (const download of LAZYBRO_CLI_DOWNLOADS) {
      expect(download.kind).toBe("cli")
    }
  })

  test("every link is under the floating lazybro release and has a label", () => {
    for (const download of LAZYBRO_DOWNLOADS) {
      expect(download.url).toStartWith(BASE)
      expect(download.label.length).toBeGreaterThan(0)
    }
    expect(new Set(LAZYBRO_DOWNLOADS.map((d) => d.id)).size).toBe(
      LAZYBRO_DOWNLOADS.length
    )
  })

  test("the Windows installer and CLI keep their .exe extension", () => {
    const windowsApp = LAZYBRO_DOWNLOADS.find((d) => d.id === "windows-app")
    const windowsCli = LAZYBRO_DOWNLOADS.find((d) => d.id === "windows-x64-cli")
    expect(windowsApp?.url.endsWith(".exe")).toBe(true)
    expect(windowsCli?.url.endsWith(".exe")).toBe(true)
  })
})
