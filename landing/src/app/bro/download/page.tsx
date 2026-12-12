import type { Metadata } from "next";
import Link from "next/link";
import { DownloadPicker } from "@/components/landing/bro/download-picker";
import { OG_IMAGE, SITE_URL } from "@/components/landing/features-data";
import { SiteFooter } from "@/components/landing/site-footer";
import { SiteHeader } from "@/components/landing/site-header";
import { LAZYBRO_VERSION } from "@/lib/version";

const TITLE = "Download LazyBro";
const DESCRIPTION =
  "A friend sent you this link. Download LazyBro for your computer: it keeps their encrypted backups on your disk, and it can't read them.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/bro/download" },
  openGraph: {
    title: `${TITLE} · LazyBackup`,
    description: DESCRIPTION,
    type: "website",
    url: `${SITE_URL}/bro/download`,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: `${TITLE} · LazyBackup`,
    description: DESCRIPTION,
    images: [OG_IMAGE.url],
  },
};

export default function BroDownloadPage() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-noise pointer-events-none fixed inset-0 opacity-60" />
      <SiteHeader variant="features" />

      <section className="relative overflow-hidden border-b border-white/[0.06]">
        <div
          className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_top,black_25%,transparent_70%)]"
          aria-hidden
        />
        <div
          className="pointer-events-none absolute -right-40 top-10 h-[420px] w-[420px] rounded-full bg-amber-400/10 blur-[110px]"
          aria-hidden
        />
        <div className="relative container mx-auto px-5 pb-14 pt-12 md:px-8 md:pb-16 md:pt-20">
          <div className="min-w-0 max-w-3xl">
            <span className="inline-flex items-center gap-2 rounded-full border border-amber-300/20 bg-amber-300/[0.06] px-3 py-1 text-sm text-amber-100/90">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-300" />
              LazyBro v{LAZYBRO_VERSION}
            </span>
            <h1 className="mt-7 text-[2.5rem] font-semibold leading-[1.04] tracking-tight sm:text-6xl">
              Get <span className="text-gradient">LazyBro</span>
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-slate-400">
              A friend sent you this. LazyBro keeps their encrypted backups on
              your disk &mdash; it can&rsquo;t read them.
            </p>
            <p className="mt-4 text-sm text-slate-500">
              New to Bro Space?{" "}
              <Link
                href="/bro"
                className="text-emerald-300 underline underline-offset-4 hover:text-emerald-200"
              >
                What is Bro Space? →
              </Link>
            </p>
          </div>
        </div>
      </section>

      <section className="relative py-14 md:py-20">
        <div className="container mx-auto px-5 md:px-8">
          <div className="mx-auto max-w-3xl">
            <DownloadPicker />
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
