import type { Metadata } from "next";
import Link from "next/link";
import { CronVsLazy } from "@/components/landing/cron-vs-lazy";
import { DashboardShowcase } from "@/components/landing/dashboard-showcase";
import { FeatureBento } from "@/components/landing/feature-bento";
import {
  GITHUB_URL,
  OG_IMAGE,
  SITE_URL,
  XDA_REVIEW_URL,
} from "@/components/landing/features-data";
import { FlowHero } from "@/components/landing/flow-hero";
import { InstallTabs } from "@/components/landing/install-tabs";
import { MobileShowcase } from "@/components/landing/mobile-showcase";
import { composeCommand, dockerRunCommand } from "@/lib/install-commands";
import { ScreenshotsGallery } from "@/components/landing/screenshots-gallery";
import { SiteHeader } from "@/components/landing/site-header";
import { SiteFooter } from "@/components/landing/site-footer";
import {
  highlightHref,
  lazybackupHighlights,
  lazybroHighlights,
} from "@/lib/release-highlights";
import { LATEST_VERSION, LAZYBRO_VERSION } from "@/lib/version";

export const metadata: Metadata = {
  title: {
    absolute: "LazyBackup — From → To backups for your servers",
  },
  description:
    "Self-hosted From→To backups for local, SSH, and S3: paths, Docker volumes, databases, Git—no agents, streaming dedup, restore tests, selective restore, age vault, Bro Space, MCP.",
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "LazyBackup — From → To backups for your servers",
    description:
      "From→To backups with no agents, streaming dedup, restore tests, browse files and selective restore, age vault, Bro Space, and MCP—self-hosted.",
    url: SITE_URL,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "LazyBackup — From → To backups for your servers",
    description:
      "Self-hosted From→To backups with no agents, streaming dedup, restore tests, selective restore, age encryption, and MCP.",
    images: [OG_IMAGE.url],
  },
};

const envVars = [
  { name: "DATABASE_URL", default: "file:./data.db" },
  { name: "PORT", default: "3000" },
  { name: "BACKUP_STORAGE_PATH", default: "./backups" },
  { name: "SSH_KEYS_PATH", default: "./lazybackup-ssh" },
  { name: "AUTH_SECRET", default: "(auto in settings)" },
  { name: "AUTH_COOKIE_SECURE", default: "unset (false)" },
] as const;

const bunCommand = `git clone ${GITHUB_URL}.git
cd lazybackup
cp .env.example .env   # optional
bun install
bun run db:migrate
bun run build && bun run start`;

const broPoints = [
  {
    title: "Encrypted, so they can't read it",
    desc: "Everything leaves your box as age ciphertext. Your friend stores files they cannot open.",
  },
  {
    title: "Nothing to open on their side",
    desc: "LazyBro runs on their machine and only dials out to your LazyBackup. No ports, no router changes.",
  },
  {
    title: "Survive losing your server",
    desc: "Make a recovery kit. On a fresh install, /recover fetches your instance backup from the friend and restores it. Schedules start paused until you press Resume schedules.",
  },
] as const;

const worksWith = [
  "Postgres",
  "MySQL",
  "MariaDB",
  "SQLite",
  "Docker volumes",
  "Git",
  "AWS S3",
  "Cloudflare R2",
  "MinIO",
  "Backblaze B2",
  "age",
] as const;

const startSteps = [
  {
    title: "Run the container",
    desc: "Mount a folder for backups, open localhost:3000 and set an app password.",
  },
  {
    title: "Add a server or bucket",
    desc: "SSH host, S3 profile, or Git remote. Test it on the spot.",
  },
  {
    title: "Pick From → To",
    desc: "Choose what to copy and where, validate, set a schedule. Done.",
  },
] as const;

export default function Home() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-noise pointer-events-none fixed inset-0 opacity-60" />
      <SiteHeader />

      <section
        id="hero"
        className="relative overflow-hidden border-b border-white/[0.06]"
      >
        <div
          className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_top,black_25%,transparent_70%)]"
          aria-hidden
        />
        <div className="relative container mx-auto grid grid-cols-[minmax(0,1fr)] gap-14 px-5 pb-16 pt-12 md:px-8 md:pb-20 md:pt-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:items-center lg:gap-14">
          <div className="min-w-0">
            <Link
              href="/changelog"
              className="inline-flex max-w-full items-center gap-2 rounded-full border border-white/10 bg-white/[0.03] py-1 pl-1 pr-3 text-sm text-slate-300 transition hover:border-emerald-400/30 hover:bg-white/[0.05]"
            >
              <span className="rounded-full bg-emerald-400/15 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                v{LATEST_VERSION}
              </span>
              <span className="truncate">See what changed in this release</span>
              <span aria-hidden className="text-slate-500">
                →
              </span>
            </Link>
            <h1 className="mt-7 text-[2.5rem] font-semibold leading-[1.04] tracking-tight sm:text-6xl xl:text-[4.25rem]">
              Lazy to set up.
              <br />
              <span className="text-gradient">Paranoid about your data.</span>
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-slate-400">
              A self-hosted panel that copies files, Docker volumes, databases,
              and Git repos from any server to any disk, SSH host, S3
              bucket, or a friend&rsquo;s machine over Bro Space. It checks the route before it runs, can test that
              a backup really restores, refuses to replace good copies when
              a source is suddenly empty, and tells you the moment a backup
              fails.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <Link
                href="#cta"
                className="inline-flex items-center justify-center rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-3.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110"
              >
                Run it with Docker
              </Link>
              <Link
                href={GITHUB_URL}
                className="inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/[0.03] px-6 py-3.5 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.06]"
              >
                View on GitHub
              </Link>
            </div>
            <p className="mt-6 font-mono text-xs leading-relaxed text-slate-500">
              <span className="text-slate-400 [overflow-wrap:anywhere]">
                docker pull ghcr.io/ceneka/lazybackup
              </span>{" "}
              <span className="whitespace-nowrap">
                <span className="mx-1 text-slate-700">·</span>MIT
              </span>{" "}
              <span className="whitespace-nowrap">
                <span className="mx-1 text-slate-700">·</span>amd64 + arm64
              </span>
            </p>
            <figure className="mt-8 max-w-xl border-l-2 border-emerald-400/40 pl-4">
              <blockquote className="text-sm leading-relaxed text-slate-300">
                &ldquo;One of the best tools aimed at solving that problem that
                I&rsquo;ve come across lately.&rdquo;
              </blockquote>
              <figcaption className="mt-1.5 text-sm text-slate-500">
                Featured on{" "}
                <a
                  href={XDA_REVIEW_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-emerald-300 underline-offset-4 transition hover:text-emerald-200 hover:underline"
                >
                  XDA
                </a>
                , November 2026
              </figcaption>
            </figure>
          </div>
          <div className="min-w-0">
            <FlowHero />
          </div>
        </div>
        <div className="relative border-t border-white/[0.06]">
          <div className="container mx-auto flex flex-wrap items-center gap-x-6 gap-y-3 px-5 py-6 md:px-8">
            <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-slate-600">
              Works with
            </span>
            {worksWith.map((name) => (
              <span key={name} className="text-sm text-slate-400">
                {name}
              </span>
            ))}
          </div>
        </div>
      </section>

      <section
        id="bro-space"
        className="relative overflow-hidden border-b border-white/[0.06]"
      >
        <div
          className="pointer-events-none absolute inset-0 bg-gradient-to-br from-emerald-950/40 via-transparent to-cyan-950/20"
          aria-hidden
        />
        <div className="relative container mx-auto px-5 py-20 md:px-8 md:py-28">
          <div className="grid gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] lg:items-center lg:gap-16">
            <div className="min-w-0">
              <p className="inline-flex items-center gap-2 font-mono text-xs uppercase tracking-[0.2em] text-emerald-400/80">
                <span className="rounded-full bg-emerald-400/15 px-2 py-0.5 text-[11px] tracking-normal text-emerald-300 ring-1 ring-emerald-400/30">
                  LazyBro v{LAZYBRO_VERSION}: {lazybroHighlights.label}
                </span>
                Bro Space
              </p>
              <h2 className="mt-4 text-3xl font-semibold tracking-tight text-slate-100 md:text-5xl">
                Offsite backups at a friend&rsquo;s place.
              </h2>
              <p className="mt-5 text-lg leading-relaxed text-slate-400">
                Pair with an invite code and keep a copy on a friend&rsquo;s
                disk. Free, self-hosted, and nothing to open on their side.
              </p>
              <Link
                href="/bro"
                className="mt-9 inline-flex items-center justify-center rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-3.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110"
              >
                Explore Bro Space &rarr;
              </Link>
            </div>
            <ul className="grid min-w-0 gap-4 sm:grid-cols-3 lg:grid-cols-1">
              {broPoints.map((point) => (
                <li
                  key={point.title}
                  className="rounded-2xl border border-white/[0.08] bg-[#0a1120]/80 p-6"
                >
                  <p className="font-medium text-slate-100">{point.title}</p>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">
                    {point.desc}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="relative border-b border-white/[0.06] bg-white/[0.015]">
        <div className="container mx-auto flex flex-col gap-4 px-5 py-6 md:flex-row md:items-center md:gap-6 md:px-8">
          <p className="shrink-0 font-mono text-[11px] uppercase tracking-[0.2em] text-slate-500">
            What&rsquo;s new in {LATEST_VERSION}
          </p>
          <ul className="flex flex-wrap gap-2">
            {lazybackupHighlights.items.map((item) => (
              <li
                key={item}
                className="rounded-full border border-white/10 bg-white/[0.03] px-3 py-1 text-sm text-slate-300"
              >
                {item}
              </li>
            ))}
          </ul>
          <div className="flex shrink-0 gap-4 text-sm font-medium">
            <Link
              href={highlightHref(lazybackupHighlights)}
              className="text-emerald-300 transition hover:text-emerald-200"
            >
              {lazybackupHighlights.post
                ? "Read the release post"
                : "Read the release notes"}{" "}
              &rarr;
            </Link>
            <Link
              href="/changelog"
              className="text-slate-400 transition hover:text-slate-200"
            >
              Changelog
            </Link>
          </div>
        </div>
      </section>

      <DashboardShowcase />

      <MobileShowcase />

      <CronVsLazy />

      <FeatureBento />

      <ScreenshotsGallery />

      <section
        id="cta"
        className="relative overflow-hidden py-24 md:py-32"
      >
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-emerald-950/30 to-transparent" />
        <div className="relative container mx-auto px-5 md:px-8">
          <div className="mx-auto max-w-3xl text-center">
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-emerald-400/80">
              Deploy
            </p>
            <h2 className="mt-3 text-3xl font-semibold tracking-tight text-slate-100 md:text-5xl">
              Running in five minutes.
            </h2>
          </div>

          <ol className="mx-auto mt-12 grid max-w-4xl gap-6 sm:grid-cols-3">
            {startSteps.map((step, i) => (
              <li key={step.title} className="flex gap-3 sm:flex-col">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-emerald-400/40 font-mono text-sm text-emerald-300">
                  {i + 1}
                </span>
                <div>
                  <p className="font-medium text-slate-100">{step.title}</p>
                  <p className="mt-1 text-sm leading-relaxed text-slate-400">
                    {step.desc}
                  </p>
                </div>
              </li>
            ))}
          </ol>

          <div className="mx-auto max-w-3xl">
            <InstallTabs
              dockerCommand={dockerRunCommand}
              composeCommand={composeCommand}
              bunCommand={bunCommand}
            />
            <div className="mx-auto mt-5 grid max-w-2xl gap-3 text-left text-sm leading-relaxed text-slate-400 sm:grid-cols-2">
              <div className="rounded-xl border border-amber-400/20 bg-amber-400/[0.04] px-4 py-3">
                <p className="font-medium text-amber-200">Before you expose it</p>
                <p className="mt-1">
                  A fresh panel has no password, so it listens on localhost
                  only. Set an app password first, then drop the{" "}
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    127.0.0.1:
                  </code>{" "}
                  prefix to reach it from your LAN. Generate SSH keys in the
                  app; to reuse existing ones, mount a dedicated folder, never
                  your whole{" "}
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    ~/.ssh
                  </code>
                  .
                </p>
              </div>
              <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-4 py-3">
                <p className="font-medium text-slate-200">Database or volumes on the same box?</p>
                <p className="mt-1">
                  The image includes the Docker CLI but not{" "}
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    pg_dump
                  </code>
                  /
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    mysqldump
                  </code>
                  . For containers here, mount{" "}
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    /var/run/docker.sock
                  </code>{" "}
                  (gives control of the whole host — only with a password and
                  not exposed) and use <code>docker exec</code>, or add this
                  host as an SSH server (its LAN IP or{" "}
                  <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-300">
                    172.17.0.1
                  </code>
                  , not localhost).
                </p>
              </div>
            </div>
            <p className="mt-5 text-center text-sm leading-relaxed text-slate-500">
              Multi-arch image (linux/amd64, linux/arm64). Unraid and TrueNAS
              SCALE templates live in{" "}
              <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-400">
                deploy/
              </code>
              . On plain HTTP (typical LAN), leave{" "}
              <code className="rounded bg-white/5 px-1 py-0.5 font-mono text-slate-400">
                AUTH_COOKIE_SECURE
              </code>{" "}
              unset so the login session works.
            </p>

            <details className="group mt-10 rounded-xl border border-white/[0.06] bg-white/[0.02] px-5 py-4">
              <summary className="cursor-pointer list-none text-sm font-medium text-slate-300 marker:hidden">
                <span className="inline-flex items-center gap-2">
                  <span className="text-slate-500 transition group-open:rotate-90" aria-hidden>
                    ▸
                  </span>
                  Environment variables
                </span>
              </summary>
              <dl className="mt-4 grid gap-3 sm:grid-cols-2">
                {envVars.map((v) => (
                  <div
                    key={v.name}
                    className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-4 py-3"
                  >
                    <dt className="font-mono text-sm text-emerald-300/90">
                      {v.name}
                    </dt>
                    <dd className="mt-1 font-mono text-xs text-slate-500">
                      default: {v.default}
                    </dd>
                  </div>
                ))}
              </dl>
            </details>

            <p className="mt-10 text-center text-sm text-slate-500">
              Built with Bun, Next.js, SQLite, rsync, and age. Open source
              under MIT.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-3">
              <Link
                href={GITHUB_URL}
                className="inline-flex items-center justify-center rounded-xl bg-white px-6 py-3 text-sm font-semibold text-slate-950 transition hover:bg-slate-200"
              >
                View on GitHub
              </Link>
              <Link
                href="/features"
                className="inline-flex items-center justify-center rounded-xl border border-white/15 px-6 py-3 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
              >
                Feature reference
              </Link>
              <Link
                href="/blog"
                className="inline-flex items-center justify-center rounded-xl border border-white/15 px-6 py-3 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
              >
                Read the blog
              </Link>
            </div>
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
