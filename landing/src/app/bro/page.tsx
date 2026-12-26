import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { BroHeroDiagram } from "@/components/landing/bro/bro-hero-diagram";
import { CopyShareLink } from "@/components/landing/bro/copy-share-link";
import { LAZYBRO_APP_BUILDS } from "@/components/landing/bro/downloads";
import {
  GITHUB_URL,
  LAZYBRO_RELEASE_URL,
  OG_IMAGE,
  SITE_URL,
} from "@/components/landing/features-data";
import { SiteFooter } from "@/components/landing/site-footer";
import { SiteHeader } from "@/components/landing/site-header";
import { lazybroHighlights } from "@/lib/release-highlights";
import { LAZYBRO_VERSION } from "@/lib/version";

const TITLE = "Bro Space: offsite backups at a friend's place";
const DESCRIPTION =
  "Trade spare disk with someone you trust. LazyBackup encrypts every backup before it leaves your server; your friend's LazyBro stores files it cannot read. No open ports on their side, no monthly bill.";

export const metadata: Metadata = {
  title: "Bro Space",
  description: DESCRIPTION,
  alternates: { canonical: "/bro" },
  openGraph: {
    title: `${TITLE} · LazyBackup`,
    description: DESCRIPTION,
    type: "website",
    url: `${SITE_URL}/bro`,
    images: [OG_IMAGE],
  },
  twitter: {
    card: "summary_large_image",
    title: `${TITLE} · LazyBackup`,
    description: DESCRIPTION,
    images: [OG_IMAGE.url],
  },
};

const whyFriend = [
  {
    label: "Cloud bucket",
    verdict: "Offsite, but a bill every month and one more account to secure.",
    tone: "muted",
  },
  {
    label: "USB drive in a drawer",
    verdict: "Free, but it sits in the same house as the server it protects.",
    tone: "muted",
  },
  {
    label: "A friend's spare disk",
    verdict:
      "A different house, a different power line, no bill. You return the favour with your own spare space.",
    tone: "good",
  },
] as const;

const steps = [
  {
    n: "1",
    title: "Create an invite",
    body: "Settings → Bro Space → Invite a friend. Pick how much space to ask for (LazyBackup suggests a size from your backups) and send the lb1.… code however you like.",
    chip: "lb1.eyJ2IjoxLCJob3N0Ijoi…",
  },
  {
    n: "2",
    title: "Your friend runs LazyBro",
    body: "A small app for Linux, macOS or Windows. They paste the invite, choose a folder, and leave it running. It only dials out to your LazyBackup, so their router stays closed.",
    chip: "http://127.0.0.1:3789",
  },
  {
    n: "3",
    title: "Back up To your friend",
    body: "In any backup, set To = the friend. Files, Docker volumes, databases, Git mirrors, even LazyBackup itself. History marks a run as stored once your friend confirms it.",
    chip: "To: Basement NAS · bro",
  },
] as const;

const recovery = [
  {
    title: "Back up LazyBackup itself to your friend",
    body: "An instance backup packs the database, your encryption keys and SSH key rows, wrapped with a passphrase only you know.",
  },
  {
    title: "Print or save a recovery kit",
    body: "Settings → Bro Space → Recovery kit. One lbrk1.… code with everything a fresh install needs to find your friend again. Making one asks for your app password or passkey.",
  },
  {
    title: "The server dies",
    body: "Disk, fire, theft, a bad rm. Your backups were at your friend's place the whole time.",
  },
  {
    title: "Fresh install → /recover",
    body: "Start a new LazyBackup at the same address, open /recover, paste the kit and the passphrase. It pulls the archive from your friend and restores it on the next restart: configs, keys, history. Schedules stay paused until you press Resume schedules; backups newer than the recovered records restore after you confirm.",
  },
] as const;

const polite = [
  {
    title: "Quota you both agreed on",
    body: "Each invite carries a size (10, 25, 50, 100 GB or custom). LazyBackup suggests one from your real backup sizes.",
  },
  {
    title: "Never fills their disk",
    body: "Both sides refuse an upload that would leave less than 1 GiB free, instead of failing halfway.",
  },
  {
    title: "Speed limit",
    body: "Your friend can cap LazyBro's transfer speed so your backups never eat their evening video call.",
  },
  {
    title: "Offline is fine",
    body: "Backups land in a local mailbox and still succeed. Delivery catches up when LazyBro is back; no failure alerts for a sleeping laptop.",
  },
  {
    title: "Retry now, back off later",
    body: "LazyBro has a Retry now button (Sync now when the friend runs LazyBackup), and an unreachable side is retried with growing delays, up to 30 minutes.",
  },
  {
    title: "Retention presets",
    body: "Keep 1 week, 2 weeks, 1 month or 3 months. The number of versions follows the backup's schedule; the last version your friend holds stays until a newer one arrives.",
  },
  {
    title: "Confirmed, not assumed",
    body: "A run only counts as offsite once your friend's side reports every object it needs arrived and its SHA-256 matches. Until then History says waiting, not done. After a disconnect or new pairing, nothing is reused until their app lists what it still has.",
  },
  {
    title: "A 7-day goodbye",
    body: "Removing a friend keeps their copies for 7 days unless you choose to delete now, and their side says so instead of failing silently.",
  },
] as const;

const faq = [
  {
    q: "What can my friend see?",
    a: "Encrypted files, their names (like app.sql.gz.age) and sizes. Never the contents: the age keys stay on your server, and LazyBro has nothing to decrypt with.",
  },
  {
    q: "Does my friend need to open ports or have a public IP?",
    a: "No. LazyBro only makes outbound connections to your LazyBackup. Your LazyBackup needs an address LazyBro can reach: an HTTPS URL, or Tailscale (LazyBackup can fill in your Tailscale address for you).",
  },
  {
    q: "What happens when their computer is off?",
    a: "Backups still run and succeed; the encrypted copy waits in your local mailbox and History shows it as waiting. When LazyBro comes back it pulls everything and confirms each file.",
  },
  {
    q: "How much can I store?",
    a: "Whatever quota you agreed on in the invite. A single backup file can be up to 32 GiB, and a friend can hold up to 20 000 files for you.",
  },
  {
    q: "How fast is a restore?",
    a: "As fast as your friend's upload. Restore pulls your copy back from them in 4 MiB chunks while their LazyBro is running.",
  },
  {
    q: "Can two LazyBackups pair with each other?",
    a: "Yes. Paste the invite in the other instance's Bro Space tab and you can trade space both ways.",
  },
  {
    q: "Does it cost anything?",
    a: "No. LazyBackup and LazyBro are MIT-licensed and self-hosted. The only price is returning the favour.",
  },
] as const;

const DOWNLOAD_PAGE_URL = `${SITE_URL}/bro/download`;

function SectionHeading({
  eyebrow,
  title,
  children,
  center = false,
}: {
  eyebrow: string;
  title: React.ReactNode;
  children?: React.ReactNode;
  center?: boolean;
}) {
  return (
    <div className={center ? "mx-auto max-w-3xl text-center" : "max-w-3xl"}>
      <p className="font-mono text-xs uppercase tracking-[0.2em] text-emerald-400/80">
        {eyebrow}
      </p>
      <h2 className="mt-3 text-3xl font-semibold tracking-tight text-slate-100 md:text-4xl">
        {title}
      </h2>
      {children ? (
        <p className="mt-4 text-base leading-relaxed text-slate-400">{children}</p>
      ) : null}
    </div>
  );
}

/** Real LazyBro screens, captured by landing/scripts/capture-lazybro.ts. */
const LAZYBRO_SHOTS = [
  {
    src: "/screenshots/lazybro-setup.png",
    label: "Welcome",
    caption: "First run: a name and the invite you sent. That is the whole setup.",
    alt: "LazyBro first-run screen: Set up in 3 steps with the name Alex and a pasted lb1 invite, then Connect",
  },
  {
    src: "/screenshots/lazybro-overview.png",
    label: "Overview",
    caption: "How much space they lend, what is used, and the encrypted backups that arrived.",
    alt: "LazyBro Overview connected to Sam: lending 25 GB with 3.1 MB used, All caught up, My backups summary and two stored encrypted backups",
  },
  {
    src: "/screenshots/lazybro-my-backups.png",
    label: "My backups",
    caption: "Your friend can back up their own folders to your LazyBackup too, encrypted with their key.",
    alt: "LazyBro My backups with two folders, Photos and Taxes, each with schedule, versions kept, last and next backup, and Back up now",
  },
  {
    src: "/screenshots/lazybro-settings.png",
    label: "Settings",
    caption: "The lent folder, start at login and a transfer speed limit.",
    alt: "LazyBro Settings: the lent folder ~/LazyBro/Sam with free disk space, Start LazyBro when I log in, Transfer speed 5 MB/s and the user name",
  },
] as const;

export default function BroPage() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-noise pointer-events-none fixed inset-0 opacity-60" />
      <SiteHeader variant="features" />

      {/* Hero */}
      <section className="relative overflow-hidden border-b border-white/[0.06]">
        <div
          className="bg-grid pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_top,black_25%,transparent_70%)]"
          aria-hidden
        />
        <div
          className="pointer-events-none absolute -right-40 top-10 h-[420px] w-[420px] rounded-full bg-amber-400/10 blur-[110px]"
          aria-hidden
        />
        <div className="relative container mx-auto grid grid-cols-[minmax(0,1fr)] gap-14 px-5 pb-16 pt-12 md:px-8 md:pb-24 md:pt-20 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] lg:items-center">
          <div className="min-w-0">
            <span className="inline-flex items-center gap-2 rounded-full border border-amber-300/20 bg-amber-300/[0.06] px-3 py-1 text-sm text-amber-100/90">
              <span className="h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse-glow" />
              Bro Space · LazyBro v{LAZYBRO_VERSION}: {lazybroHighlights.label}
            </span>
            <h1 className="mt-7 text-[2.5rem] font-semibold leading-[1.04] tracking-tight sm:text-6xl xl:text-[4.25rem]">
              Your offsite backup
              <br />
              <span className="text-gradient">is a friend away.</span>
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-relaxed text-slate-400">
              Trade spare disk with someone you trust. LazyBackup encrypts
              every backup before it leaves your server, and your friend&rsquo;s
              LazyBro keeps files it cannot read. No open ports on their side,
              no monthly bill, and a way back if your server ever dies.
            </p>
            <div className="mt-9 flex flex-wrap items-center gap-3">
              <Link
                href="#how"
                className="inline-flex items-center justify-center rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-3.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110"
              >
                Set it up in 3 steps
              </Link>
              <Link
                href="/bro/download"
                className="inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/[0.03] px-6 py-3.5 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.06]"
              >
                Get LazyBro for your friend
              </Link>
            </div>
            <p className="mt-6 font-mono text-xs text-slate-500">
              age-encrypted · outbound-only · Linux, macOS, Windows · MIT
            </p>
          </div>
          <div className="min-w-0">
            <BroHeroDiagram />
          </div>
        </div>
      </section>

      {/* Why a friend */}
      <section className="relative border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto px-5 md:px-8">
          <SectionHeading eyebrow="Why a friend" title="The 3-2-1 rule wants one copy somewhere else.">
            Most homelabs stop at two. The third copy needs another place, and
            the easiest other place is the person who already asks you for help
            with their Wi-Fi.
          </SectionHeading>
          <div className="mt-12 grid gap-4 md:grid-cols-3">
            {whyFriend.map((item) => (
              <div
                key={item.label}
                className={
                  item.tone === "good"
                    ? "relative rounded-2xl border border-emerald-400/30 bg-emerald-400/[0.06] p-6 shadow-lg shadow-emerald-500/10"
                    : "rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6"
                }
              >
                {item.tone === "good" ? (
                  <span className="absolute -top-3 left-6 rounded-full bg-emerald-400 px-2.5 py-0.5 text-[11px] font-semibold text-slate-950">
                    Bro Space
                  </span>
                ) : null}
                <p
                  className={
                    item.tone === "good"
                      ? "text-lg font-medium text-emerald-100"
                      : "text-lg font-medium text-slate-300"
                  }
                >
                  {item.label}
                </p>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">{item.verdict}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="relative scroll-mt-20 border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto px-5 md:px-8">
          <SectionHeading eyebrow="How it works" title="Three steps, one of them is your friend's.">
            No accounts, no cloud relay. The invite carries your address and a
            one-time pairing secret; after that the two sides talk directly.
          </SectionHeading>
          <div className="mt-10 rounded-2xl border border-amber-400/20 bg-amber-400/[0.04] px-5 py-4 text-sm leading-relaxed text-slate-300">
            <p>
              <span className="font-medium text-amber-200">Before step 1:</span>{" "}
              LazyBro dials your LazyBackup, so it needs an address your friend
              can reach: an HTTPS URL or Tailscale. Behind CGNAT, or only on
              localhost? Set that up first, then put the address in Settings →
              Bro Space so the invite carries it.
            </p>
            <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
              <a
                href={`${GITHUB_URL}/blob/main/docs/bro-space.md#bro-space--tailscale-cgnat`}
                className="font-medium text-emerald-300 underline-offset-4 hover:underline"
              >
                Tailscale guide →
              </a>
              <a
                href={`${GITHUB_URL}/blob/main/docs/bro-space.md#bro-space-over-cloudflare-tunnel--access`}
                className="font-medium text-emerald-300 underline-offset-4 hover:underline"
              >
                Cloudflare Tunnel guide →
              </a>
            </p>
          </div>
          <ol className="mt-8 grid gap-5 lg:grid-cols-3">
            {steps.map((step) => (
              <li
                key={step.n}
                className="flex flex-col rounded-2xl border border-white/[0.08] bg-gradient-to-b from-white/[0.04] to-transparent p-6"
              >
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-400/15 font-mono text-sm font-semibold text-emerald-300 ring-1 ring-emerald-400/30">
                  {step.n}
                </span>
                <h3 className="mt-5 text-lg font-medium text-slate-100">{step.title}</h3>
                <p className="mt-2 flex-1 text-sm leading-relaxed text-slate-400">{step.body}</p>
                <code className="mt-5 block truncate rounded-lg border border-white/[0.06] bg-slate-950/80 px-3 py-2 font-mono text-[12px] text-slate-400">
                  {step.chip}
                </code>
              </li>
            ))}
          </ol>

          <figure className="mt-14 overflow-hidden rounded-2xl border border-white/10 bg-slate-950/60 shadow-2xl shadow-black/40">
            <div className="flex items-center gap-1.5 border-b border-white/[0.06] px-4 py-2.5">
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="ml-3 font-mono text-[11px] text-slate-500">Settings → Bro Space</span>
            </div>
            <Image
              src="/screenshots/bro-space.png"
              alt="LazyBackup Settings, Bro Space tab: a connected friend with used and lent space, Sync now, and the Recovery kit button"
              width={1440}
              height={900}
              className="h-auto w-full"
            />
          </figure>
        </div>
      </section>

      {/* What they see vs what you see */}
      <section className="relative border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto px-5 md:px-8">
          <SectionHeading eyebrow="Privacy" title="You see backups. They see noise.">
            Encryption happens on your server with keys from your age vault.
            Your friend stores ciphertext and can confirm it arrived intact,
            nothing more.
          </SectionHeading>
          <div className="mt-12 grid grid-cols-1 gap-5 md:grid-cols-2">
            <div className="rounded-2xl border border-emerald-400/20 bg-emerald-400/[0.04] p-6">
              <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-emerald-300/80">
                In your LazyBackup
              </p>
              <ul className="mt-5 space-y-3 text-sm">
                {[
                  ["Postgres · app", "stored at Basement NAS · 2h ago"],
                  ["Photos (versioned, 1 month)", "stored · 31 versions"],
                  ["LazyBackup instance", "stored · recovery kit ready"],
                ].map(([name, state]) => (
                  <li key={name} className="flex items-center justify-between gap-3 rounded-xl bg-slate-950/60 px-4 py-3">
                    <span className="text-slate-200">{name}</span>
                    <span className="flex items-center gap-1.5 text-[12px] text-emerald-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      {state}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-2xl border border-amber-300/15 bg-amber-300/[0.03] p-6">
              <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-amber-200/80">
                On your friend&rsquo;s disk
              </p>
              <ul className="mt-5 space-y-3 font-mono text-[12px]">
                {[
                  ["app/app.sql.gz.age", "1.2 GB"],
                  ["photos/2026-12-01_03-00-00/photos.tar.gz.age", "38 GB"],
                  ["instance/lazybackup-instance-….tar.gz.age", "84 MB"],
                ].map(([name, size]) => (
                  <li key={name} className="flex items-center justify-between gap-3 rounded-xl bg-slate-950/60 px-4 py-3">
                    <span className="truncate text-amber-100/70">{name}</span>
                    <span className="shrink-0 text-slate-500">{size}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-4 text-[12px] leading-relaxed text-slate-500">
                <span className="break-all font-mono text-slate-400">age-encryption.org/v1 · -&gt; X25519 …</span>{" "}
                and nothing they can open.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Recovery */}
      <section className="relative overflow-hidden border-b border-white/[0.06] py-20 md:py-28">
        <div
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-emerald-950/25 via-transparent to-transparent"
          aria-hidden
        />
        <div className="relative container mx-auto px-5 md:px-8">
          <SectionHeading
            eyebrow="Disaster recovery"
            title={
              <>
                Lose the server, <span className="text-gradient">keep everything.</span>
              </>
            }
          >
            Backups of your servers are only half the story: you also need the
            thing that knows where they are. Bro Space now keeps LazyBackup
            itself at your friend&rsquo;s place, and a recovery kit brings it back.
          </SectionHeading>
          <ol className="relative mt-14 grid gap-5 md:grid-cols-2 lg:grid-cols-4">
            {recovery.map((item, i) => (
              <li
                key={item.title}
                className="relative rounded-2xl border border-white/[0.08] bg-slate-950/60 p-6"
              >
                <span
                  className={
                    i === 2
                      ? "font-mono text-xs text-rose-300/80"
                      : "font-mono text-xs text-emerald-300/80"
                  }
                >
                  {String(i + 1).padStart(2, "0")}
                </span>
                <h3 className="mt-3 text-base font-medium text-slate-100">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">{item.body}</p>
              </li>
            ))}
          </ol>
          <figure className="mt-10 overflow-hidden rounded-2xl border border-white/10 bg-slate-950/60 shadow-2xl shadow-black/40">
            <Image
              src="/screenshots/bro-recovery-kit.png"
              alt="Recovery kit dialog for a Bro friend, asking for the current password before it shows the kit"
              width={1440}
              height={900}
              className="h-auto w-full"
            />
          </figure>
          <div className="mt-8 flex flex-wrap items-center gap-3 rounded-2xl border border-white/[0.08] bg-white/[0.02] px-5 py-4 font-mono text-[12px] text-slate-400">
            <span className="text-slate-500">kit</span>
            <code className="truncate text-emerald-200/90">lbrk1.eyJ2IjoxLCJwZWVySWQiOiJ…</code>
            <span className="ml-auto text-slate-500">keep it like a spare house key</span>
          </div>
        </div>
      </section>

      {/* Being a good guest */}
      <section className="relative border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto px-5 md:px-8">
          <SectionHeading eyebrow="Built to stay friends" title="Polite with someone else's disk.">
            Your friend is doing you a favour. Bro Space is careful with their
            space, their bandwidth, and their patience.
          </SectionHeading>
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {polite.map((item) => (
              <div
                key={item.title}
                className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-5 transition hover:border-emerald-400/25 hover:bg-white/[0.035]"
              >
                <h3 className="text-[15px] font-medium text-slate-100">{item.title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">{item.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* LazyBro download */}
      <section id="lazybro" className="relative scroll-mt-20 border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto grid gap-12 px-5 md:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-center">
          <div>
            <SectionHeading eyebrow="For your friend" title="LazyBro: paste, pick a folder, forget it.">
              One file, no installer, no account. It opens a page on their
              computer, shows how much space they lend and what&rsquo;s arriving,
              and can start itself at login.
            </SectionHeading>
            <ul className="mt-6 space-y-2 text-sm text-slate-400">
              <li>· Suggests folders and disks with their free space</li>
              <li>· Transfer speed limit and a Retry now button</li>
              <li>· Disconnect removes your copies and tells you it did</li>
            </ul>
          </div>
          <div className="rounded-2xl border border-white/10 bg-slate-950/70 p-6">
            <div className="rounded-xl border border-emerald-400/25 bg-emerald-400/[0.05] p-5">
              <p className="text-sm font-medium text-emerald-100">Share this download page</p>
              <p className="mt-1 text-[13px] leading-relaxed text-slate-400">
                One link for your friend. It picks their system and shows the
                steps to start LazyBro.
              </p>
              <div className="mt-4">
                <CopyShareLink url={DOWNLOAD_PAGE_URL} />
              </div>
              <Link
                href="/bro/download"
                className="mt-3 inline-block text-[13px] text-emerald-300 underline underline-offset-4 hover:text-emerald-200"
              >
                Open the download page →
              </Link>
            </div>
            <p className="mt-6 text-sm font-medium text-slate-200">Or pick a desktop app</p>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {LAZYBRO_APP_BUILDS.map((build) => (
                <a
                  key={build.id}
                  href={build.href}
                  className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-white/[0.03] px-4 py-3 text-sm text-slate-200 transition hover:border-emerald-400/30 hover:bg-emerald-400/[0.06]"
                >
                  {build.label}
                  <span aria-hidden className="text-slate-500">↓</span>
                </a>
              ))}
            </div>
            <p className="mt-4 text-[12px] leading-relaxed text-slate-500">
              Every build ships a SHA256SUMS file to verify the download.{" "}
              <a href={LAZYBRO_RELEASE_URL} className="text-emerald-300 hover:text-emerald-200">
                All builds and checksums →
              </a>
            </p>
          </div>
        </div>

        <div className="container mx-auto mt-14 grid gap-6 px-5 md:grid-cols-2 md:px-8">
          {LAZYBRO_SHOTS.map((shot) => (
            <figure
              key={shot.src}
              className="overflow-hidden rounded-2xl border border-white/10 bg-slate-950/60 shadow-2xl shadow-black/40"
            >
              <div className="flex items-center gap-1.5 border-b border-white/[0.06] px-4 py-2.5">
                <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                <span className="ml-3 font-mono text-[11px] text-slate-500">LazyBro → {shot.label}</span>
              </div>
              <Image src={shot.src} alt={shot.alt} width={1280} height={820} className="h-auto w-full" />
              <figcaption className="border-t border-white/[0.06] px-4 py-3 text-[13px] leading-relaxed text-slate-400">
                {shot.caption}
              </figcaption>
            </figure>
          ))}
        </div>
      </section>

      {/* FAQ */}
      <section className="relative border-b border-white/[0.06] py-20 md:py-24">
        <div className="container mx-auto px-5 md:px-8">
          <SectionHeading eyebrow="Straight answers" title="Questions friends ask." center />
          <div className="mx-auto mt-10 max-w-3xl divide-y divide-white/[0.06] rounded-2xl border border-white/[0.08] bg-white/[0.02]">
            {faq.map((item) => (
              <details key={item.q} className="group px-6 py-5">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[15px] font-medium text-slate-200">
                  {item.q}
                  <span
                    aria-hidden
                    className="text-slate-500 transition group-open:rotate-45"
                  >
                    +
                  </span>
                </summary>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="relative overflow-hidden py-24 md:py-32">
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-emerald-950/30 to-transparent" />
        <div className="relative container mx-auto px-5 text-center md:px-8">
          <h2 className="mx-auto max-w-3xl text-3xl font-semibold tracking-tight text-slate-100 md:text-5xl">
            Run LazyBackup. Text a friend.
          </h2>
          <p className="mx-auto mt-5 max-w-xl text-base text-slate-400">
            Five minutes for the container, one message for the invite. Your
            third copy is somewhere else by tonight.
          </p>
          <div className="mt-9 flex flex-wrap items-center justify-center gap-3">
            <Link
              href="/#cta"
              className="inline-flex items-center justify-center rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-6 py-3.5 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110"
            >
              Deploy LazyBackup
            </Link>
            <Link
              href="/blog/bro-space-pairing-lazybro"
              className="inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/[0.03] px-6 py-3.5 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.06]"
            >
              Read the setup guide
            </Link>
          </div>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}
