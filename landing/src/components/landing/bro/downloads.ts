import {
  GITHUB_URL,
  LAZYBRO_CLI_LINUX_ARM64_URL,
  LAZYBRO_CLI_LINUX_X64_URL,
  LAZYBRO_CLI_MACOS_ARM64_URL,
  LAZYBRO_CLI_MACOS_X64_URL,
  LAZYBRO_CLI_WINDOWS_URL,
  LAZYBRO_LINUX_DEB_URL,
  LAZYBRO_LINUX_URL,
  LAZYBRO_MACOS_ARM64_URL,
  LAZYBRO_MACOS_X64_URL,
  LAZYBRO_WINDOWS_URL,
} from "@/components/landing/features-data";

export type LazyBroOs = "linux" | "macos" | "windows";

/**
 * `app`: the desktop app (tray + window, self-updating). Offered first.
 * `cli`: the windowless command-line binary for servers and headless machines.
 */
export type LazyBroKind = "app" | "cli";

export type LazyBroBuildId =
  | "windows-app"
  | "macos-arm64-app"
  | "macos-x64-app"
  | "linux-x64-app"
  | "linux-x64-deb"
  | "windows-x64-cli"
  | "linux-x64-cli"
  | "linux-arm64-cli"
  | "darwin-arm64-cli"
  | "darwin-x64-cli";

export type LazyBroBuild = {
  id: LazyBroBuildId;
  label: string;
  os: LazyBroOs;
  arch: "x64" | "arm64";
  kind: LazyBroKind;
  href: string;
  /** File name inside the release (also what the user ends up with on disk). */
  file: string;
};

/**
 * Single source of truth for every LazyBro download offered on the landing site.
 * Desktop apps first, then the command-line binaries. The `file` names must
 * match `.github/workflows/publish-lazybro.yml` (checked by
 * `src/lib/bro/release-assets.test.ts`).
 */
export const LAZYBRO_BUILDS: readonly LazyBroBuild[] = [
  {
    id: "windows-app",
    label: "Windows (installer)",
    os: "windows",
    arch: "x64",
    kind: "app",
    href: LAZYBRO_WINDOWS_URL,
    file: "LazyBro-setup-windows-x64.exe",
  },
  {
    id: "macos-arm64-app",
    label: "macOS Apple silicon",
    os: "macos",
    arch: "arm64",
    kind: "app",
    href: LAZYBRO_MACOS_ARM64_URL,
    file: "LazyBro-macos-arm64.dmg",
  },
  {
    id: "macos-x64-app",
    label: "macOS Intel",
    os: "macos",
    arch: "x64",
    kind: "app",
    href: LAZYBRO_MACOS_X64_URL,
    file: "LazyBro-macos-x64.dmg",
  },
  {
    id: "linux-x64-app",
    label: "Linux x64 (AppImage)",
    os: "linux",
    arch: "x64",
    kind: "app",
    href: LAZYBRO_LINUX_URL,
    file: "LazyBro-linux-x64.AppImage",
  },
  {
    id: "linux-x64-deb",
    label: "Linux x64 (.deb, Debian/Ubuntu)",
    os: "linux",
    arch: "x64",
    kind: "app",
    href: LAZYBRO_LINUX_DEB_URL,
    file: "LazyBro-linux-x64.deb",
  },
  {
    id: "windows-x64-cli",
    label: "Windows x64",
    os: "windows",
    arch: "x64",
    kind: "cli",
    href: LAZYBRO_CLI_WINDOWS_URL,
    file: "lazybro-windows-x64.exe",
  },
  {
    id: "linux-x64-cli",
    label: "Linux x64",
    os: "linux",
    arch: "x64",
    kind: "cli",
    href: LAZYBRO_CLI_LINUX_X64_URL,
    file: "lazybro-linux-x64",
  },
  {
    id: "linux-arm64-cli",
    label: "Linux ARM64 (Raspberry Pi, ARM servers)",
    os: "linux",
    arch: "arm64",
    kind: "cli",
    href: LAZYBRO_CLI_LINUX_ARM64_URL,
    file: "lazybro-linux-arm64",
  },
  {
    id: "darwin-arm64-cli",
    label: "macOS Apple silicon",
    os: "macos",
    arch: "arm64",
    kind: "cli",
    href: LAZYBRO_CLI_MACOS_ARM64_URL,
    file: "lazybro-darwin-arm64",
  },
  {
    id: "darwin-x64-cli",
    label: "macOS Intel",
    os: "macos",
    arch: "x64",
    kind: "cli",
    href: LAZYBRO_CLI_MACOS_X64_URL,
    file: "lazybro-darwin-x64",
  },
];

export const LAZYBRO_APP_BUILDS = LAZYBRO_BUILDS.filter((b) => b.kind === "app");
export const LAZYBRO_CLI_BUILDS = LAZYBRO_BUILDS.filter((b) => b.kind === "cli");

/** The app offered as the default for each OS when nothing is detected. */
export const LAZYBRO_DEFAULT_APP: Record<LazyBroOs, LazyBroBuildId> = {
  windows: "windows-app",
  macos: "macos-arm64-app",
  linux: "linux-x64-app",
};

export function getLazyBroBuild(id: LazyBroBuildId): LazyBroBuild {
  const build = LAZYBRO_BUILDS.find((b) => b.id === id);
  if (!build) throw new Error(`Unknown LazyBro build: ${id}`);
  return build;
}

export const LAZYBRO_SHA256SUMS_URL = `${GITHUB_URL}/releases/download/lazybro/SHA256SUMS`;
