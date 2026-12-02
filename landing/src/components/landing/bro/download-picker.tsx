"use client";

import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import {
  guessLazyBroBuild,
  type BuildGuess,
  type PlatformSignals,
} from "@/components/landing/bro/detect";
import {
  getLazyBroBuild,
  LAZYBRO_BUILDS,
  LAZYBRO_SHA256SUMS_URL,
  type LazyBroBuildId,
  type LazyBroOs,
} from "@/components/landing/bro/downloads";
import { LAZYBRO_RELEASE_URL } from "@/components/landing/features-data";

type UserAgentDataLike = {
  platform?: string;
  mobile?: boolean;
  getHighEntropyValues?: (
    hints: string[],
  ) => Promise<{ architecture?: string; platform?: string }>;
};

/**
 * `ready: false` is what the server renders and what the first client render
 * shows too, so hydration matches. Detection runs only after mount.
 */
type Detection = { ready: false } | { ready: true; guess: BuildGuess | null };

const HINTS: Record<
  NonNullable<BuildGuess["hint"]>,
  { build: LazyBroBuildId; text: string; cta: string }
> = {
  "intel-mac": {
    build: "darwin-x64",
    text: "Intel Mac?",
    cta: "Download the Intel build",
  },
  "arm-linux": {
    build: "linux-arm64",
    text: "ARM computer (Raspberry Pi, Linux on Apple silicon)?",
    cta: "Download the ARM64 build",
  },
};

const OS_TITLE: Record<LazyBroOs, string> = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
};

const DEFAULT_FILE: Record<LazyBroOs, string> = {
  linux: "lazybro-linux-x64",
  macos: "lazybro-darwin-arm64",
  windows: "lazybro-windows-x64.exe",
};

const PRIMARY_BUTTON =
  "inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-4 text-base font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110 sm:w-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070b14]";

const LINK =
  "text-emerald-300 underline underline-offset-4 hover:text-emerald-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 rounded-sm";

const CODE =
  "rounded-md bg-slate-950/80 px-1.5 py-0.5 font-mono text-[0.85em] text-emerald-100/90 break-all";

const BLOCK =
  "mt-4 block whitespace-pre-wrap break-all rounded-xl border border-white/[0.06] bg-slate-950/80 px-4 py-3 font-mono text-[12px] leading-relaxed text-slate-300";

function nextSteps(os: LazyBroOs, file: string): ReactNode[] {
  switch (os) {
    case "linux":
      return [
        <>
          Open a terminal in the folder you downloaded it to and make it
          runnable: <code className={CODE}>chmod +x {file}</code>
        </>,
        <>
          Start it with <code className={CODE}>./{file}</code>. If no page
          appears, open <code className={CODE}>http://127.0.0.1:3789</code> in
          your browser.
        </>,
      ];
    case "macos":
      return [
        <>
          Open Terminal in your Downloads folder and run{" "}
          <code className={CODE}>chmod +x {file}</code>.
        </>,
        <>
          If macOS blocks it, right-click the file and choose <strong>Open</strong>,
          or run once:{" "}
          <code className={CODE}>xattr -d com.apple.quarantine {file}</code>
        </>,
        <>
          Start it with <code className={CODE}>./{file}</code>. If no page
          appears, open <code className={CODE}>http://127.0.0.1:3789</code>.
        </>,
      ];
    case "windows":
      return [
        <>Double-click <code className={CODE}>{file}</code>.</>,
        <>
          If SmartScreen says <strong>Windows protected your PC</strong>, that
          is expected: this build is new and not code-signed yet. Click{" "}
          <strong>More info</strong>, then <strong>Run anyway</strong>. See the{" "}
          <Link href="/code-signing" className={LINK}>
            code signing policy
          </Link>
          .
        </>,
        <>
          LazyBro has no window. It runs in the background and opens its page
          at <code className={CODE}>http://127.0.0.1:3789</code> in your
          browser. Double-click the file again to reopen that tab.
        </>,
        <>
          To stop LazyBro, click <strong>Quit LazyBro</strong> in its page.
          Closing the tab does not stop it.
        </>,
      ];
  }
}

function StepCard({ os, file }: { os: LazyBroOs; file: string }) {
  const steps = nextSteps(os, file);
  return (
    <div className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6">
      <h3 className="text-base font-medium text-slate-100">{OS_TITLE[os]}</h3>
      <ol className="mt-4 space-y-3 text-sm leading-relaxed text-slate-400">
        {steps.map((step, i) => (
          <li key={i} className="flex gap-3">
            <span className="font-mono text-xs text-emerald-300/80">{i + 1}</span>
            <span className="min-w-0">{step}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function DownloadPicker() {
  const [detection, setDetection] = useState<Detection>({ ready: false });

  useEffect(() => {
    let active = true;
    const done = (guess: BuildGuess | null) => {
      if (active) setDetection({ ready: true, guess });
    };

    const nav = navigator;
    const uaData = (nav as unknown as { userAgentData?: UserAgentDataLike })
      .userAgentData;
    const base: PlatformSignals = {
      userAgent: nav.userAgent,
      platform: uaData?.platform || nav.platform,
      mobile: uaData?.mobile,
      maxTouchPoints: nav.maxTouchPoints,
    };

    if (uaData?.getHighEntropyValues) {
      uaData
        .getHighEntropyValues(["architecture", "bitness", "platform"])
        .then(
          (values) =>
            done(
              guessLazyBroBuild({
                ...base,
                platform: values.platform || base.platform,
                architecture: values.architecture,
              }),
            ),
          () => done(guessLazyBroBuild(base)),
        );
    } else {
      done(guessLazyBroBuild(base));
    }

    return () => {
      active = false;
    };
  }, []);

  const guess = detection.ready ? detection.guess : null;
  const primary = guess ? getLazyBroBuild(guess.id) : null;
  const hint = guess?.hint ? HINTS[guess.hint] : null;
  const stepOses: LazyBroOs[] = primary ? [primary.os] : ["linux", "macos", "windows"];
  const stepFile = (os: LazyBroOs) =>
    primary && primary.os === os ? primary.file : DEFAULT_FILE[os];

  return (
    <div className="space-y-16">
      {/* Primary action */}
      <div className="rounded-3xl border border-emerald-400/25 bg-gradient-to-b from-emerald-400/[0.08] to-transparent p-6 shadow-xl shadow-emerald-950/30 md:p-8">
        {primary ? (
          <>
            <p className="text-sm text-slate-400">
              Detected from this browser: <span className="text-slate-200">{primary.label}</span>.
              Not right? Pick another system below.
            </p>
            <a href={primary.href} className={`mt-5 ${PRIMARY_BUTTON}`}>
              Download for {primary.label}
              <span aria-hidden>↓</span>
            </a>
            <p className="mt-3 break-all font-mono text-xs text-slate-500">{primary.file}</p>
            {hint ? (
              <p className="mt-5 text-sm text-slate-400">
                {hint.text}{" "}
                <a href={getLazyBroBuild(hint.build).href} className={LINK}>
                  {hint.cta} →
                </a>
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p className="text-sm leading-relaxed text-slate-400">
              {detection.ready
                ? "LazyBro runs on a desktop or server, not on phones or tablets. If you're on a computer, pick your system below."
                : "Pick your system below and LazyBro downloads for it."}
            </p>
            <a href="#other-systems" className={`mt-5 ${PRIMARY_BUTTON}`}>
              Choose your system
              <span aria-hidden>↓</span>
            </a>
          </>
        )}
      </div>

      {/* Next steps */}
      <section aria-labelledby="next-steps-heading" id="next-steps" className="scroll-mt-24">
        <h2
          id="next-steps-heading"
          className="text-2xl font-semibold tracking-tight text-slate-100 md:text-3xl"
        >
          Next steps
        </h2>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          LazyBro is one file, with no installer and no account. Run it on the
          computer that will hold your friend&rsquo;s backups.
        </p>
        <div
          className={`mt-6 grid gap-5 ${stepOses.length > 1 ? "md:grid-cols-3" : ""}`}
        >
          {stepOses.map((os) => (
            <StepCard key={os} os={os} file={stepFile(os)} />
          ))}
        </div>
        <div className="mt-5 rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6">
          <h3 className="text-base font-medium text-slate-100">Then, in LazyBro</h3>
          <ol className="mt-4 grid gap-3 text-sm leading-relaxed text-slate-400 md:grid-cols-3">
            <li className="flex gap-3">
              <span className="font-mono text-xs text-emerald-300/80">1</span>
              <span>Enter your name, so your friend knows it&rsquo;s you.</span>
            </li>
            <li className="flex gap-3">
              <span className="font-mono text-xs text-emerald-300/80">2</span>
              <span>
                Paste the whole invite your friend sent. The code inside starts
                with <code className={CODE}>lb1.</code>
              </span>
            </li>
            <li className="flex gap-3">
              <span className="font-mono text-xs text-emerald-300/80">3</span>
              <span>
                Choose a folder for their backups. LazyBro suggests places with
                free space.
              </span>
            </li>
          </ol>
          <p className="mt-5 text-[13px] leading-relaxed text-slate-500">
            LazyBro only moves data while it&rsquo;s open. Turn on{" "}
            <span className="text-slate-400">Start LazyBro when I log in</span>{" "}
            so your friend&rsquo;s backups keep arriving after a restart.
          </p>
        </div>
      </section>

      {/* All builds */}
      <section aria-labelledby="other-systems-heading" id="other-systems" className="scroll-mt-24">
        <h2
          id="other-systems-heading"
          className="text-2xl font-semibold tracking-tight text-slate-100 md:text-3xl"
        >
          Other systems
        </h2>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
          Every build is the same LazyBro. Pick the one that matches the computer
          you&rsquo;re installing on.
        </p>
        <ul className="mt-6 grid gap-3 sm:grid-cols-2">
          {LAZYBRO_BUILDS.map((build) => {
            const yours = primary?.id === build.id;
            return (
              <li key={build.id}>
                <a
                  href={build.href}
                  className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 py-3 transition hover:border-emerald-400/30 hover:bg-emerald-400/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
                >
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-2 text-sm text-slate-200">
                      {build.label}
                      {yours ? (
                        <span className="rounded-full bg-emerald-400/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300 ring-1 ring-emerald-400/30">
                          Your system
                        </span>
                      ) : null}
                    </span>
                    <span className="mt-1 block break-all font-mono text-[11px] text-slate-500">
                      {build.file}
                    </span>
                  </span>
                  <span aria-hidden className="shrink-0 text-slate-500">↓</span>
                </a>
              </li>
            );
          })}
        </ul>
      </section>

      {/* Verify */}
      <section
        aria-labelledby="verify-heading"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6 md:p-8"
      >
        <h2 id="verify-heading" className="text-lg font-medium text-slate-100">
          Check the download (optional)
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          Every release publishes a{" "}
          <a href={LAZYBRO_SHA256SUMS_URL} className={LINK}>
            SHA256SUMS
          </a>{" "}
          file. Download it into the same folder as LazyBro and check it. Only
          the files you downloaded are compared.
        </p>
        <code className={BLOCK}>
          {`curl -fsSLO ${LAZYBRO_SHA256SUMS_URL}\n`}
          {"sha256sum -c SHA256SUMS --ignore-missing      # Linux\n"}
          {"shasum -a 256 -c SHA256SUMS --ignore-missing  # macOS"}
        </code>
        <p className="mt-4 text-sm leading-relaxed text-slate-400">
          On Windows, run{" "}
          <code className={CODE}>certutil -hashfile lazybro-windows-x64.exe SHA256</code>{" "}
          and compare the result with the matching line.
        </p>
        <p className="mt-5 text-sm">
          <a href={LAZYBRO_RELEASE_URL} className={LINK}>
            All builds and checksums on the release page →
          </a>
        </p>
      </section>

    </div>
  );
}
