import type { Metadata } from "next";
import Link from "next/link";
import {
  GITHUB_URL,
  LAZYBRO_RELEASE_URL,
  SITE_URL,
} from "@/components/landing/features-data";
import { SiteFooter } from "@/components/landing/site-footer";
import { SiteHeader } from "@/components/landing/site-header";

const TITLE = "Code signing policy";
const DESCRIPTION =
  "How LazyBro's Windows build is signed (when signing is live), who approves releases, and what LazyBro does with your data.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/code-signing" },
  openGraph: {
    title: `${TITLE} · LazyBackup`,
    description: DESCRIPTION,
    type: "website",
    url: `${SITE_URL}/code-signing`,
  },
};

const LINK =
  "text-emerald-300 underline underline-offset-4 hover:text-emerald-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 rounded-sm";

const CODE =
  "rounded-md bg-slate-950/80 px-1.5 py-0.5 font-mono text-[0.85em] text-emerald-100/90 break-all";

const CARD = "rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6 md:p-8";

export default function CodeSigningPage() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-grid pointer-events-none fixed inset-0 opacity-40" />
      <SiteHeader variant="features" />

      <header className="relative border-b border-white/[0.08]">
        <div className="container mx-auto px-5 py-14 md:px-8 md:py-16">
          <p className="font-mono text-xs uppercase tracking-wider text-slate-500">
            /code-signing
          </p>
          <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight text-slate-100 sm:text-4xl">
            Code signing policy
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-400">
            This page describes how the Windows build of{" "}
            <Link href="/bro/download" className={LINK}>
              LazyBro
            </Link>{" "}
            is signed, who may approve a signed release, and what LazyBro does
            with your data.
          </p>
        </div>
      </header>

      <main className="relative">
        <div className="container mx-auto max-w-3xl space-y-8 px-5 py-12 md:px-8 md:py-16">
          <section className="rounded-2xl border border-amber-300/25 bg-amber-300/[0.05] p-6 md:p-8">
            <h2 className="text-lg font-medium text-amber-100">
              Status: being set up
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-slate-300">
              Code signing for the Windows build is not live yet. We are
              preparing to apply to the free open-source program of the
              SignPath Foundation. Until a release says it is signed, the
              Windows LazyBro file is <strong>not</strong> code-signed, and
              Windows SmartScreen may warn about it. This page will be updated
              when signing is in place.
            </p>
          </section>

          <section className={CARD} aria-labelledby="attribution-heading">
            <h2 id="attribution-heading" className="text-lg font-medium text-slate-100">
              Attribution
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-slate-400">
              Once signing is live, signed LazyBro releases will carry this
              notice:
            </p>
            <p className="mt-4 rounded-xl border border-white/[0.06] bg-slate-950/80 px-4 py-3 text-sm text-slate-200">
              Free code signing provided by{" "}
              <a href="https://about.signpath.io" className={LINK} target="_blank" rel="noopener noreferrer">
                SignPath.io
              </a>
              , certificate by{" "}
              <a href="https://signpath.org" className={LINK} target="_blank" rel="noopener noreferrer">
                SignPath Foundation
              </a>
            </p>
            <p className="mt-4 text-sm leading-relaxed text-slate-400">
              The certificate is issued to SignPath Foundation, which is the
              publisher shown on signed files. It is not issued to an
              individual.
            </p>
          </section>

          <section className={CARD} aria-labelledby="scope-heading">
            <h2 id="scope-heading" className="text-lg font-medium text-slate-100">
              What is signed
            </h2>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-slate-400 marker:text-emerald-500/70">
              <li>
                The Windows command-line executable,{" "}
                <code className={CODE}>lazybro-windows-x64.exe</code>, is the
                file in the signing request. The Windows desktop installer,{" "}
                <code className={CODE}>LazyBro-setup-windows-x64.exe</code>, is
                not code-signed yet, so SmartScreen warns about it until a
                release says otherwise. Both are built from the public source in{" "}
                <a href={GITHUB_URL} className={LINK} target="_blank" rel="noopener noreferrer">
                  {GITHUB_URL.replace("https://", "")}
                </a>
                .
              </li>
              <li>
                The file is built by the GitHub Actions workflow{" "}
                <code className={CODE}>publish-lazybro.yml</code> on
                GitHub-hosted runners, and the signing request is submitted from
                that workflow. No one signs files by hand.
              </li>
              <li>
                Files that are not built from this repository, such as
                third-party downloads, are not signed by this project.
              </li>
            </ul>
          </section>

          <section className={CARD} aria-labelledby="roles-heading">
            <h2 id="roles-heading" className="text-lg font-medium text-slate-100">
              Team and roles
            </h2>
            <dl className="mt-4 space-y-4 text-sm leading-relaxed text-slate-400">
              <div>
                <dt className="font-medium text-slate-200">Authors and committers</dt>
                <dd>
                  People trusted to change the source code without extra review:{" "}
                  <a href="https://github.com/Ceneka" className={LINK} target="_blank" rel="noopener noreferrer">
                    Ceneka
                  </a>{" "}
                  (maintainer).
                </dd>
              </div>
              <div>
                <dt className="font-medium text-slate-200">Reviewers</dt>
                <dd>
                  Review every change proposed by someone who is not a committer,
                  such as a pull request:{" "}
                  <a href="https://github.com/Ceneka" className={LINK} target="_blank" rel="noopener noreferrer">
                    Ceneka
                  </a>{" "}
                  (maintainer).
                </dd>
              </div>
              <div>
                <dt className="font-medium text-slate-200">Approvers</dt>
                <dd>
                  Approve each signing request, which means deciding that a
                  release may be signed:{" "}
                  <a href="https://github.com/Ceneka" className={LINK} target="_blank" rel="noopener noreferrer">
                    Ceneka
                  </a>{" "}
                  (maintainer). Every release needs this manual approval.
                </dd>
              </div>
            </dl>
            <p className="mt-5 text-sm leading-relaxed text-slate-400">
              Every team member uses multi-factor authentication for both GitHub
              and SignPath.
            </p>
          </section>

          <section className={CARD} aria-labelledby="release-heading">
            <h2 id="release-heading" className="text-lg font-medium text-slate-100">
              Release process
            </h2>
            <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-slate-400 marker:text-emerald-500/70">
              <li>
                A release is cut from this repository by pushing a{" "}
                <code className={CODE}>bro-v*</code> or <code className={CODE}>v*</code> tag,
                or by a manual workflow run.
              </li>
              <li>
                The workflow builds the binaries and submits the Windows file for
                signing. SignPath checks that it came from this repository and
                workflow (origin verification).
              </li>
              <li>
                The maintainer approves the signing request. A denied request is
                not signed.
              </li>
              <li>
                The signed file is published with a SHA256SUMS file on the{" "}
                <a href={LAZYBRO_RELEASE_URL} className={LINK} target="_blank" rel="noopener noreferrer">
                  LazyBro release page
                </a>
                . Product name is LazyBro, and product version matches{" "}
                <code className={CODE}>bro/package.json</code>.
              </li>
            </ol>
          </section>

          <section className={CARD} aria-labelledby="privacy-heading">
            <h2 id="privacy-heading" className="text-lg font-medium text-slate-100">
              Privacy
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-slate-400">
              LazyBro does not transfer information to other networked systems
              unless you ask it to. Specifically:
            </p>
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-slate-400 marker:text-emerald-500/70">
              <li>
                It connects only to the LazyBackup instance you pair it with,
                for the Bro Space transfers you set up.
              </li>
              <li>
                Its own web page runs on your computer at{" "}
                <code className={CODE}>127.0.0.1</code>.
              </li>
              <li>
                It has no telemetry, no analytics and no automatic update check.
              </li>
            </ul>
            <p className="mt-4 text-sm leading-relaxed text-slate-400">
              Downloading LazyBro happens in your browser from GitHub Releases,
              and GitHub&rsquo;s own privacy statement applies to that download.
            </p>
          </section>

          <section className={CARD} aria-labelledby="contact-heading">
            <h2 id="contact-heading" className="text-lg font-medium text-slate-100">
              Problems and complaints
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-slate-400">
              If you think a signed LazyBro file breaks this policy, report it
              in{" "}
              <a href={`${GITHUB_URL}/issues`} className={LINK} target="_blank" rel="noopener noreferrer">
                GitHub issues
              </a>
              . The project team helps investigate and find the root cause.
            </p>
          </section>

          <p className="text-xs leading-relaxed text-slate-500">
            Policy text follows the requirements of the SignPath Foundation
            open-source program. Last updated 2026-12-02.{" "}
            <Link href="/bro/download" className={LINK}>
              Back to the LazyBro download →
            </Link>
          </p>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
