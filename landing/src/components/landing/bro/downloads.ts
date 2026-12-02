import {
  GITHUB_URL,
  LAZYBRO_LINUX_ARM64_URL,
  LAZYBRO_LINUX_URL,
  LAZYBRO_MACOS_ARM64_URL,
  LAZYBRO_MACOS_X64_URL,
  LAZYBRO_WINDOWS_URL,
} from "@/components/landing/features-data";

export type LazyBroOs = "linux" | "macos" | "windows";

export type LazyBroBuildId =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-arm64"
  | "darwin-x64"
  | "windows-x64";

export type LazyBroBuild = {
  id: LazyBroBuildId;
  label: string;
  os: LazyBroOs;
  arch: "x64" | "arm64";
  href: string;
  /** File name inside the release (also what the user ends up with on disk). */
  file: string;
};

/** Single source of truth for every LazyBro binary offered on the landing site. */
export const LAZYBRO_BUILDS: readonly LazyBroBuild[] = [
  {
    id: "linux-x64",
    label: "Linux x64",
    os: "linux",
    arch: "x64",
    href: LAZYBRO_LINUX_URL,
    file: "lazybro-linux-x64",
  },
  {
    id: "linux-arm64",
    label: "Linux ARM64",
    os: "linux",
    arch: "arm64",
    href: LAZYBRO_LINUX_ARM64_URL,
    file: "lazybro-linux-arm64",
  },
  {
    id: "darwin-arm64",
    label: "macOS Apple Silicon",
    os: "macos",
    arch: "arm64",
    href: LAZYBRO_MACOS_ARM64_URL,
    file: "lazybro-darwin-arm64",
  },
  {
    id: "darwin-x64",
    label: "macOS Intel",
    os: "macos",
    arch: "x64",
    href: LAZYBRO_MACOS_X64_URL,
    file: "lazybro-darwin-x64",
  },
  {
    id: "windows-x64",
    label: "Windows x64",
    os: "windows",
    arch: "x64",
    href: LAZYBRO_WINDOWS_URL,
    file: "lazybro-windows-x64.exe",
  },
];

export function getLazyBroBuild(id: LazyBroBuildId): LazyBroBuild {
  const build = LAZYBRO_BUILDS.find((b) => b.id === id);
  if (!build) throw new Error(`Unknown LazyBro build: ${id}`);
  return build;
}

export const LAZYBRO_SHA256SUMS_URL = `${GITHUB_URL}/releases/download/lazybro/SHA256SUMS`;
