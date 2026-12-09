/**
 * LazyBro downloads shown in the invite wizard.
 *
 * Keep the URLs in step with `.github/workflows/publish-lazybro.yml` (the
 * release `files:` list). `release-assets.test.ts` fails when a name here is
 * not published there. This is the single source for the host UI: do not
 * repeat the URLs in components.
 */
export const LAZYBRO_RELEASE_URL =
  "https://github.com/Ceneka/lazybackup/releases/tag/lazybro"

/** `app`: the desktop app (tray + window). `cli`: windowless binary for servers. */
export type LazyBroDownloadKind = "app" | "cli"

export type LazyBroDownloadId =
  | "windows-app"
  | "macos-arm64-app"
  | "macos-x64-app"
  | "linux-x64-app"
  | "linux-x64-deb"
  | "windows-x64-cli"
  | "linux-x64-cli"
  | "linux-arm64-cli"
  | "darwin-arm64-cli"
  | "darwin-x64-cli"

export type LazyBroDownload = {
  id: LazyBroDownloadId
  kind: LazyBroDownloadKind
  label: string
  url: string
}

export const LAZYBRO_DOWNLOADS: readonly LazyBroDownload[] = [
  {
    id: "windows-app",
    kind: "app",
    label: "Windows",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-setup-windows-x64.exe",
  },
  {
    id: "macos-arm64-app",
    kind: "app",
    label: "macOS Apple silicon",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-macos-arm64.dmg",
  },
  {
    id: "macos-x64-app",
    kind: "app",
    label: "macOS Intel",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-macos-x64.dmg",
  },
  {
    id: "linux-x64-app",
    kind: "app",
    label: "Linux (AppImage)",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-linux-x64.AppImage",
  },
  {
    id: "linux-x64-deb",
    kind: "app",
    label: "Linux (.deb)",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-linux-x64.deb",
  },
  {
    id: "windows-x64-cli",
    kind: "cli",
    label: "Windows x64",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-windows-x64.exe",
  },
  {
    id: "linux-x64-cli",
    kind: "cli",
    label: "Linux x64",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-linux-x64",
  },
  {
    id: "linux-arm64-cli",
    kind: "cli",
    label: "Linux ARM64",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-linux-arm64",
  },
  {
    id: "darwin-arm64-cli",
    kind: "cli",
    label: "macOS Apple silicon",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-darwin-arm64",
  },
  {
    id: "darwin-x64-cli",
    kind: "cli",
    label: "macOS Intel",
    url: "https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-darwin-x64",
  },
] as const

export const LAZYBRO_APP_DOWNLOADS = LAZYBRO_DOWNLOADS.filter((d) => d.kind === "app")
export const LAZYBRO_CLI_DOWNLOADS = LAZYBRO_DOWNLOADS.filter((d) => d.kind === "cli")
