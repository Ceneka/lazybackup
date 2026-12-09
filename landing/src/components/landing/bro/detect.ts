import type { LazyBroBuildId } from "@/components/landing/bro/downloads";

/**
 * A best guess, not a promise. `hint` names a second build worth offering
 * when the guess could plausibly be wrong.
 */
export type BuildGuess = {
  id: LazyBroBuildId;
  hint?: "intel-mac" | "arm-linux";
};

export type PlatformSignals = {
  userAgent: string;
  /** userAgentData.platform, else navigator.platform. */
  platform?: string;
  /** From getHighEntropyValues: "x86" | "arm" (Chromium only). */
  architecture?: string;
  /** userAgentData.mobile */
  mobile?: boolean;
  maxTouchPoints?: number;
};

type Family = "windows" | "mac" | "linux";

function familyOf(platform: string, ua: string): Family | null {
  if (/^win/i.test(platform)) return "windows";
  if (/^mac/i.test(platform)) return "mac";
  if (/linux/i.test(platform)) return "linux";
  // platform was empty or unrecognised: fall back to the user agent string.
  if (/windows nt/i.test(ua)) return "windows";
  if (/macintosh|mac os x/i.test(ua)) return "mac";
  if (/linux|x11/i.test(ua)) return "linux";
  return null;
}

/**
 * Maps browser signals to a LazyBro build. Returns null when the device is
 * not a desktop/server we ship for (phones, tablets, ChromeOS, unknown).
 */
export function guessLazyBroBuild(signals: PlatformSignals): BuildGuess | null {
  const ua = signals.userAgent;
  const platform = signals.platform ?? "";
  const arch = (signals.architecture ?? "").toLowerCase();

  if (signals.mobile || /android|iphone|ipad|ipod|mobile|cros/i.test(ua)) return null;
  // iPadOS requests the desktop site and reports "Macintosh" with touch points.
  if (/macintosh/i.test(ua) && (signals.maxTouchPoints ?? 0) > 1) return null;

  const family = familyOf(platform, ua);

  if (family === "windows") return { id: "windows-app" };

  if (family === "mac") {
    if (arch === "arm") return { id: "macos-arm64-app" };
    if (arch === "x86") return { id: "macos-x64-app" };
    // Safari and Firefox don't expose the CPU architecture, and every Mac
    // since late 2020 is Apple Silicon, so guess that and offer Intel too.
    return { id: "macos-arm64-app", hint: "intel-mac" };
  }

  if (family === "linux") {
    if (arch === "arm" || /aarch64|arm64/i.test(ua)) return { id: "linux-arm64-cli" };
    if (arch === "x86") return { id: "linux-x64-app" };
    return { id: "linux-x64-app", hint: "arm-linux" };
  }

  return null;
}
