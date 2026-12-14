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
  LAZYBRO_APP_BUILDS,
  LAZYBRO_CLI_BUILDS,
  LAZYBRO_DEFAULT_APP,
  LAZYBRO_SHA256SUMS_URL,
  type LazyBroBuild,
  type LazyBroBuildId,
  type LazyBroOs,
} from "@/components/landing/bro/downloads";
import {
  LAZYBRO_LINUX_DEB_URL,
  LAZYBRO_RELEASE_URL,
} from "@/components/landing/features-data";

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
    build: "macos-x64-app",
    text: "Intel Mac?",
    cta: "Download the Intel app",
  },
  "arm-linux": {
    build: "linux-arm64-cli",
    text: "ARM computer (Raspberry Pi, Linux on ARM servers)?",
    cta: "Download the ARM64 command-line build",
  },
};

const OS_TITLE: Record<LazyBroOs, string> = {
  linux: "Linux",
  macos: "macOS",
  windows: "Windows",
};

const PRIMARY_BUTTON =
  "inline-flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-4 text-base font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110 sm:w-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070b14]";

const LINK =
  "text-emerald-300 underline underline-offset-4 hover:text-emerald-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 rounded-sm";

const CODE =
  "rounded-md bg-slate-950/80 px-1.5 py-0.5 font-mono text-[0.85em] text-emerald-100/90 break-all";

const BLOCK =
  "mt-3 block whitespace-pre-wrap break-all rounded-xl border border-white/[0.06] bg-slate-950/80 px-4 py-3 font-mono text-[12px] leading-relaxed text-slate-300";

const CALLOUT =
  "rounded-xl border border-amber-300/40 bg-amber-300/[0.06] p-3";

type Step = { text: ReactNode; important?: boolean };

const MACOS_XATTR = "xattr -cr /Applications/LazyBro.app";

/** Steps for the desktop app, by OS. */
function appSteps(os: LazyBroOs, file: string): Step[] {
  switch (os) {
    case "windows":
      return [
        {
          text: (
            <>
              Run <code className={CODE}>{file}</code> and follow the installer.
            </>
          ),
        },
        {
          text: (
            <>
              If SmartScreen says <strong>Windows protected your PC</strong>,
              that is expected: this build is not code-signed yet. Click{" "}
              <strong>More info</strong>, then <strong>Run anyway</strong>. See
              the{" "}
              <Link href="/code-signing" className={LINK}>
                code signing policy
              </Link>
              .
            </>
          ),
        },
        {
          text: (
            <>
              LazyBro lives in the system tray, the icons next to the clock
              (click the <strong>^</strong> arrow if it is hidden). Click its
              icon to open the window.
            </>
          ),
        },
      ];
    case "macos":
      return [
        {
          text: (
            <>
              Open the <code className={CODE}>.dmg</code> and drag{" "}
              <strong>LazyBro</strong> into <strong>Applications</strong>.
            </>
          ),
        },
        {
          important: true,
          text: (
            <>
              <strong>Before the first start:</strong> the app is not
              notarized yet, so macOS may say it <strong>is damaged</strong> or{" "}
              <strong>can&rsquo;t be opened</strong>. Open Terminal and run:
              <code className={BLOCK}>{MACOS_XATTR}</code>
              Then open LazyBro again from Applications.
            </>
          ),
        },
        {
          text: (
            <>
              Alternative: if macOS shows an <strong>unverified developer</strong>{" "}
              dialog instead, open <strong>System Settings → Privacy &amp; Security</strong>{" "}
              and click <strong>Open Anyway</strong>.
            </>
          ),
        },
      ];
    case "linux":
      return [
        {
          text: (
            <>
              Make the AppImage runnable:{" "}
              <code className={CODE}>chmod +x {file}</code>
            </>
          ),
        },
        {
          text: (
            <>
              Start it with <code className={CODE}>./{file}</code>. Or, on
              Debian or Ubuntu, install the package instead:{" "}
              <code className={CODE}>sudo apt install ./LazyBro-linux-x64.deb</code>
            </>
          ),
        },
      ];
  }
}

/** Steps for the windowless command-line binary. */
function cliSteps(os: LazyBroOs, file: string): Step[] {
  const open = (
    <>
      open <code className={CODE}>http://127.0.0.1:3789</code> in your browser.
    </>
  );
  if (os === "windows") {
    return [
      { text: <>Double-click <code className={CODE}>{file}</code>.</> },
      {
        text: (
          <>
            If SmartScreen says <strong>Windows protected your PC</strong>, click{" "}
            <strong>More info</strong>, then <strong>Run anyway</strong> (the
            build is not code-signed yet).
          </>
        ),
      },
      {
        text: (
          <>
            It has no window. It runs in the background and opens its page at{" "}
            <code className={CODE}>http://127.0.0.1:3789</code>. Double-click
            the file again to reopen that tab. Click <strong>Quit LazyBro</strong>{" "}
            in its page to stop it; closing the tab does not stop it.
          </>
        ),
      },
    ];
  }
  return [
    {
      text: (
        <>
          Make it runnable: <code className={CODE}>chmod +x {file}</code>
        </>
      ),
    },
    {
      text: (
        <>
          Start it with <code className={CODE}>./{file}</code>. If no page
          appears, {open}
        </>
      ),
    },
  ];
}

function stepsFor(build: LazyBroBuild): Step[] {
  return build.kind === "cli"
    ? cliSteps(build.os, build.file)
    : appSteps(build.os, build.file);
}

function StepCard({ title, steps }: { title: string; steps: Step[] }) {
  return (
    <div className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6">
      <h3 className="text-base font-medium text-slate-100">{title}</h3>
      <ol className="mt-4 space-y-3 text-sm leading-relaxed text-slate-400">
        {steps.map((step, i) => (
          <li
            key={i}
            className={`flex gap-3 ${step.important ? CALLOUT : ""}`}
          >
            <span className="font-mono text-xs text-emerald-300/80">{i + 1}</span>
            <span className="min-w-0">{step.text}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function BuildRow({ build, yours }: { build: LazyBroBuild; yours: boolean }) {
  return (
    <li>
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
  // Steps for the detected build only; otherwise one card per desktop app.
  const stepBuilds: LazyBroBuild[] = primary
    ? [primary]
    : (["windows", "macos", "linux"] as const).map((os) =>
        getLazyBroBuild(LAZYBRO_DEFAULT_APP[os]),
      );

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
              Download for {OS_TITLE[primary.os]}
              <span aria-hidden>↓</span>
            </a>
            <p className="mt-3 break-all font-mono text-xs text-slate-500">{primary.file}</p>
            {primary.kind === "app" && primary.os === "linux" ? (
              <p className="mt-3 text-sm text-slate-400">
                On Debian or Ubuntu you can use the{" "}
                <a href={LAZYBRO_LINUX_DEB_URL} className={LINK}>
                  .deb package
                </a>{" "}
                instead.
              </p>
            ) : null}
            {primary.kind === "cli" ? (
              <p className="mt-3 text-sm text-slate-400">
                This is the command-line build: it has no window, so it suits
                servers and machines without a desktop.
              </p>
            ) : null}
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
        <p className="mt-6 rounded-xl border border-white/[0.06] bg-slate-950/50 px-4 py-3 text-[13px] leading-relaxed text-slate-400">
          From this version on, the desktop app updates itself. If you already
          run the old command-line binary, download the desktop app once; you
          should not need to download it again.
        </p>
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
          LazyBro has no account. Install it on the computer that will hold your
          friend&rsquo;s backups, and leave it running.
        </p>
        <div
          className={`mt-6 grid gap-5 ${stepBuilds.length > 1 ? "md:grid-cols-3" : ""}`}
        >
          {stepBuilds.map((build) => (
            <StepCard
              key={build.id}
              title={
                build.kind === "cli"
                  ? `${OS_TITLE[build.os]} · command line`
                  : OS_TITLE[build.os]
              }
              steps={stepsFor(build)}
            />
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
          The desktop app is the one most people want. Pick the file that matches
          the computer you&rsquo;re installing on.
        </p>

        <h3 className="mt-8 text-base font-medium text-slate-200">Desktop app</h3>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2">
          {LAZYBRO_APP_BUILDS.map((build) => (
            <BuildRow key={build.id} build={build} yours={primary?.id === build.id} />
          ))}
        </ul>

        <h3 className="mt-8 text-base font-medium text-slate-200">
          Command line / server (no window)
        </h3>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-500">
          For servers and headless machines, and for Linux ARM64, which has no
          desktop app yet. These run without a window and open their page at{" "}
          <code className={CODE}>http://127.0.0.1:3789</code>.
        </p>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2">
          {LAZYBRO_CLI_BUILDS.map((build) => (
            <BuildRow key={build.id} build={build} yours={primary?.id === build.id} />
          ))}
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
          <code className={CODE}>certutil -hashfile LazyBro-setup-windows-x64.exe SHA256</code>{" "}
          and compare the result with the matching line. For the command-line
          build, use <code className={CODE}>lazybro-windows-x64.exe</code>.
        </p>
        <p className="mt-5 text-sm">
          <a href={LAZYBRO_RELEASE_URL} className={LINK}>
            All builds and checksums on the release page →
          </a>
        </p>
      </section>

      {/* Code signing */}
      <section
        aria-labelledby="signing-heading"
        className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6 md:p-8"
      >
        <h2 id="signing-heading" className="text-lg font-medium text-slate-100">
          Code signing
        </h2>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          LazyBro uses the{" "}
          <a href="https://signpath.org" className={LINK}>
            SignPath Foundation
          </a>{" "}
          for Windows code signing: free code signing provided by{" "}
          <a href="https://signpath.io" className={LINK}>
            SignPath.io
          </a>
          , certificate by{" "}
          <a href="https://signpath.org" className={LINK}>
            SignPath Foundation
          </a>
          . Signing is being set up, so current Windows builds are not signed
          yet. See the{" "}
          <Link href="/code-signing" className={LINK}>
            code signing policy
          </Link>
          .
        </p>
      </section>

    </div>
  );
}
