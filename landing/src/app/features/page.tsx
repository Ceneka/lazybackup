import type { Metadata } from "next";
import Link from "next/link";
import {
  GITHUB_URL,
  OG_IMAGE,
  SITE_URL,
  detailedFeatures,
} from "@/components/landing/features-data";
import { SiteFooter } from "@/components/landing/site-footer";
import { SiteHeader } from "@/components/landing/site-header";
import { lazybackupHighlights } from "@/lib/release-highlights";
import { LATEST_VERSION } from "@/lib/version";

export const metadata: Metadata = {
  title: "Features",
  description:
    "Technical reference for LazyBackup: agentless From→To endpoints, streaming deduplicated storage, restore tests, Browse files and selective restore, verify and repair, linked copies, verified archives, file metadata preservation, age vault, Bro Space, API reference and OpenAPI spec, MCP.",
  alternates: {
    canonical: "/features",
  },
  openGraph: {
    title: "Features · LazyBackup",
    description:
      "Endpoints, streaming dedup, restore tests, selective restore, verify and repair, linked copies, verified archives, age vault, Bro Space, and MCP—reference-style.",
    type: "website",
    url: `${SITE_URL}/features`,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: "Features · LazyBackup",
    description:
      "From→To endpoints, streaming dedup, restore tests, selective restore, verify and repair, age vault, Bro Space, and MCP—reference-style.",
    images: [OG_IMAGE.url],
  },
};

export default function FeaturesPage() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-grid pointer-events-none fixed inset-0 opacity-40" />
      <SiteHeader variant="features" />

      <header className="relative border-b border-white/[0.08]">
        <div className="container mx-auto px-5 py-14 md:px-8 md:py-16">
          <p className="font-mono text-xs uppercase tracking-wider text-slate-500">
            /features
          </p>
          <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight text-slate-100 sm:text-4xl">
            Capabilities
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-400">
            Reference for what the self-hosted app implements today. Prefer this
            page over marketing blurbs when wiring backups, health checks,
            restores, restore tests, Browse files and selective restore,
            deduplicated storage verification and repair, validation, webhooks,
            encryption, metadata preservation, the API and OpenAPI spec, or MCP.
          </p>
          <p className="mt-3 max-w-2xl text-sm text-slate-500">
            Version {LATEST_VERSION} adds {lazybackupHighlights.summary}.
            Earlier releases added recovery kits and{" "}
            <Link href="/bro" className="text-emerald-300 transition hover:text-emerald-200">
              Bro Space
            </Link>{" "}
            retention, hard-linked versions, and skipped unchanged uploads—see
            the{" "}
            <Link
              href="/changelog"
              className="text-emerald-300 transition hover:text-emerald-200"
            >
              changelog
            </Link>{" "}
            or the{" "}
            <Link
              href="/blog"
              className="text-emerald-300 transition hover:text-emerald-200"
            >
              blog
            </Link>
            .
          </p>
          <nav
            aria-label="Feature sections"
            className="mt-8 flex flex-wrap gap-2 border-t border-white/[0.06] pt-6"
          >
            {detailedFeatures.map((f) => (
              <a
                key={f.id}
                href={`#${f.id}`}
                className="font-mono text-xs text-slate-500 transition hover:text-emerald-300"
              >
                #{f.id}
              </a>
            ))}
          </nav>
        </div>
      </header>

      <main className="relative">
        <div className="container mx-auto px-5 py-12 md:px-8 md:py-16">
          <div className="mx-auto max-w-3xl divide-y divide-white/[0.08]">
            {detailedFeatures.map((f) => (
              <article
                key={f.id}
                id={f.id}
                className="scroll-mt-24 py-10 first:pt-0 last:pb-0"
              >
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 className="text-xl font-semibold tracking-tight text-slate-100">
                    {f.title}
                  </h2>
                  <code className="font-mono text-xs text-slate-500">{f.id}</code>
                </div>
                {f.tags && f.tags.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {f.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-white/[0.08] bg-white/[0.02] px-2 py-0.5 font-mono text-[11px] text-slate-500"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}
                <p className="mt-4 text-[15px] leading-relaxed text-slate-400">
                  {f.summary}
                </p>
                <ul className="mt-5 space-y-2.5 border-l border-white/[0.1] pl-4">
                  {f.points.map((point) => (
                    <li
                      key={point}
                      className="text-[15px] leading-relaxed text-slate-300 [overflow-wrap:anywhere]"
                    >
                      {point}
                    </li>
                  ))}
                </ul>
              </article>
            ))}
          </div>
        </div>
      </main>

      <section className="relative border-t border-white/[0.08] py-14">
        <div className="container mx-auto flex flex-col gap-4 px-5 sm:flex-row sm:items-center sm:justify-between md:px-8">
          <div>
            <h2 className="text-lg font-semibold text-slate-100">Deploy</h2>
            <p className="mt-1 text-sm text-slate-500">
              Docker image{" "}
              <code className="font-mono text-slate-400">
                ghcr.io/ceneka/lazybackup:latest
              </code>{" "}
              (linux/amd64 and linux/arm64). Unraid and TrueNAS SCALE
              templates are in{" "}
              <code className="font-mono text-slate-400">deploy/</code>.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link
              href="/#cta"
              className="inline-flex items-center justify-center rounded-md border border-white/15 bg-white/[0.04] px-4 py-2 text-sm font-medium text-slate-200 transition hover:bg-white/[0.07]"
            >
              Install
            </Link>
            <Link
              href={GITHUB_URL}
              className="inline-flex items-center justify-center rounded-md border border-white/15 px-4 py-2 text-sm font-medium text-slate-300 transition hover:bg-white/[0.05]"
            >
              GitHub
            </Link>
            <Link
              href="/blog"
              className="inline-flex items-center justify-center rounded-md border border-white/15 px-4 py-2 text-sm font-medium text-slate-300 transition hover:bg-white/[0.05]"
            >
              Blog
            </Link>
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
