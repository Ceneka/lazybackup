import type { Metadata } from "next";
import Link from "next/link";
import {
  GITHUB_URL,
  IconArrows,
  IconDatabase,
  IconDocker,
  IconMcp,
  IconRelay,
  IconServer,
} from "@/components/landing/features-data";
import { SiteFooter } from "@/components/landing/site-footer";
import { SiteHeader } from "@/components/landing/site-header";

export const metadata: Metadata = {
  title: "Compare",
  description:
    "LazyBackup vs rsync/cron, Restic, Borg and Duplicati: agentless backups over SSH for folders, Docker volumes, database dumps and Git, with streaming dedup, restore tests, selective restore, a web UI and MCP.",
  alternates: {
    canonical: "/compare",
  },
  openGraph: {
    title: "Compare · LazyBackup",
    description:
      "Streaming content-defined dedup like Restic, plus no agents, Docker volumes, database dumps, Git, S3, restore tests, selective restore, Bro Space and MCP in one web UI.",
    type: "website",
  },
};

const vsRsyncRows = [
  {
    topic: "What it is",
    rsync: "A transfer tool + a schedule you write yourself.",
    lazy: "A self-hosted control plane: jobs, history, retention, auth, restore UI.",
  },
  {
    topic: "From → To",
    rsync: "You invent paths, wrappers, and which host initiates the push/pull.",
    lazy: "Local, SSH server, or S3 on either side, including server→server (ephemeral SSH or host relay). Git remotes as source, a Bro Space friend as destination.",
  },
  {
    topic: "Docker volumes",
    rsync: "Mount paths by hand; named volumes need extra docker run / alpine glue.",
    lazy: "sourceType=docker_volume packs a named volume to .tar.gz on the source server (or this host, with the Docker socket mounted) and streams it over SSH—no temp archive on the source. A missing volume fails before packing, and so does an empty volume after earlier runs had files unless Allow empty source is on.",
  },
  {
    topic: "Databases",
    rsync: "Separate pg_dump/mysqldump scripts, credentials, and cron.",
    lazy: "Postgres / MySQL / MariaDB → .sql.gz; SQLite → .sqlite.gz (native client or docker exec + inspect hints). A PostgreSQL restore commits only after the whole dump was read; MySQL/MariaDB dumps are checked before anything is loaded.",
  },
  {
    topic: "S3 / peers",
    rsync: "Not built in (rclone/s3cmd is another stack).",
    lazy: "S3-compatible profiles as source/dest; Bro Space mailbox peers (LazyBro or LB↔LB) with forced age encryption.",
  },
  {
    topic: "Encryption",
    rsync: "You layer age/gpg yourself before/after transfer.",
    lazy: "Optional age vault before land (forced for Bro); recovery recipients + export UX.",
  },
  {
    topic: "Agents / API",
    rsync: "Shell only.",
    lazy: "Streamable HTTP MCP at /mcp + Bearer API tokens with Read only / Read & write / shell access levels. API reference in docs and an OpenAPI spec at GET /api/openapi.json; MCP manages backups, servers, S3 profiles, Git repos, SSH keys, restores, storage and statistics.",
  },
  {
    topic: "Offsite at a friend’s place",
    rsync: "Needs an SSH or rsync target you set up and keep running on the far side; no pairing, quota or disk checks built in.",
    lazy: "Bro Space: a friend runs LazyBro (outbound only) and stores age-encrypted files. Invite quota, disk checks, speed limit, and a 7-day grace period after removal.",
  },
  {
    topic: "Recovering the backup tool",
    rsync: "Your cron lines and scripts are the recovery plan; you back them up yourself.",
    lazy: "Instance archive (SQLite, age vault, DB-stored SSH key rows) behind a passphrase, optionally kept at a Bro friend. A recovery kit (lbrk1.) restores it on a fresh install via /recover; schedules start paused until you press Resume schedules, and backups newer than the recovered records restore after you confirm. Keys that exist only as files on disk are not in the archive.",
  },
  {
    topic: "Incremental and versioned storage",
    rsync: "Possible with --link-dest or --backup-dir by hand; you track versions and pruning yourself.",
    lazy: "Deduplicated storage (on by default for volumes, dumps, Git, S3 and Bro Space) stores each chunk once, encrypted or not, and folder, S3 and Git sources read only changed files. Folders to local or SSH keep a browsable mirror whose versions hard-link unchanged files.",
  },
  {
    topic: "Proving it restores",
    rsync: "You try a restore by hand, or find out when you actually need the files.",
    lazy: "Restore tests load the latest run into a throwaway container or temp folder, by hand or on a schedule, check it and clean up. A database dump fails the test when objects recorded at backup are missing.",
  },
  {
    topic: "Getting one file back",
    rsync: "Copy the file back from the mirror by hand, if it is still there.",
    lazy: "Browse files on a folder or Docker volume run in History: explore, search, download, or restore only the selected files. Nothing else at the target is changed or deleted.",
  },
  {
    topic: "When rsync wins",
    rsync: "One-off syncs, existing battle-tested scripts, maximum DIY control.",
    lazy: "Use LazyBackup when you want the same transfers with UI, schedules, and restore—not when you only need a single rsync line.",
  },
] as const;

type OtherTool = {
  name: string;
  blurb: string;
  sections?: readonly { title: string; items: readonly string[] }[];
};

const otherTools: readonly OtherTool[] = [
  {
    name: "Restic / Borg",
    blurb:
      "Mature deduplicating backup tools, each with its own repository format. LazyBackup now stores data in a similar way, so the choice comes down to what you back up and how you want to run it.",
    sections: [
      {
        title: "What LazyBackup shares with them",
        items: [
          "Content-defined chunks, stored once in packs with an index per pack.",
          "Encrypted chunks and indexes (age) when encryption is on.",
          "Incremental reads: folders, S3 prefixes and Git mirrors only read new or changed files.",
          "Streaming: no temporary archive or copy, about two 16 MiB packs of temp space.",
          "Background verify checks (quick structure check, or deep read of every pack hash and chunk blob), scheduled checks, and repair that salvages healthy chunks so the next backup re-uploads the rest.",
          "Pruning after retention: unreferenced packs are deleted and sparse packs repacked.",
        ],
      },
      {
        title: "Where LazyBackup differs",
        items: [
          "No agent: nothing to install on each server. Everything runs over SSH from one place.",
          "It understands Docker volumes, database dumps (Postgres, MySQL, MariaDB, SQLite) and Git mirrors, not only files.",
          "A web UI with schedules, history, one-click restores and failure alerts.",
          "Restore tests that load the latest run into a throwaway container or temp folder, and Browse files to restore only selected files from a folder or volume run.",
          "Server → server transfers, and S3 as a source or a destination.",
          "Bro Space: encrypted offsite copies on a friend's disk.",
          "Linked copies: the same run lands on a second destination for 3-2-1.",
          "An MCP server, so agents can check status, validate and run backups.",
          "Unencrypted backups can be rebuilt without LazyBackup, with jq, tail and head.",
        ],
      },
      {
        title: "Where Restic or Borg are still better",
        items: [
          "A mature repository format with many years in production. LazyBackup's format is younger.",
          "Pack headers that can rebuild a lost index from the pack itself; LazyBackup's indexes are separate files (Repair salvages from readable indexes or the Bro sender catalog).",
          "mount exposes a snapshot as a filesystem; LazyBackup's Browse files works per run on folder and volume backups.",
          "More storage backends through rclone.",
          "Desktop and laptop clients for Windows and macOS.",
          "Whole-disk and workstation backups.",
        ],
      },
    ],
  },
  {
    name: "Duplicati",
    blurb:
      "Desktop/server backup with many cloud backends and a full backup-set model. LazyBackup stays operator-focused on SSH boxes and container hosts: From→To endpoints, volume pack, DB dump, server→server relay, restore tests, selective restore, Status posture, and MCP—without replacing a general-purpose backup suite.",
  },
];

const wedge = [
  {
    title: "SSH control plane",
    desc: "Reuse servers as From or To. Path transfers need a key; password auth still works for test/list helpers.",
    Icon: IconServer,
  },
  {
    title: "Docker volumes + DB dumps",
    desc: "Named-volume alpine packs and logical dumps, streamed over SSH from the source server (or run on this host with the Docker socket mounted). Restore from History—local, S3, Bro, or SSH dest with a key; retarget onto a different host with an explicit confirmation. Restore tests load the latest run into a throwaway container.",
    Icon: IconDocker,
  },
  {
    title: "Database sources",
    desc: "Postgres / MySQL / MariaDB / SQLite via native client or docker exec—not “rsync the data directory.”",
    Icon: IconDatabase,
  },
  {
    title: "Server → Server",
    desc: "Ephemeral SSH for direct rsync when reachable; otherwise pull then push via the LazyBackup host.",
    Icon: IconRelay,
  },
  {
    title: "MCP for agents",
    desc: "Point Cursor/Claude at /mcp with a Bearer token. Read only / Read & write / shell access levels. Manage backups, servers, S3 profiles, Git repos and SSH keys, follow restores and restore tests, read storage, stats and settings, and use get_backup_schema. Destructive tools require confirm=true.",
    Icon: IconMcp,
  },
  {
    title: "From → To, dedup included",
    desc: "Destinations are paths or object prefixes. Store deduplicated chunks there, or keep a browsable hard-linked mirror for folders.",
    Icon: IconArrows,
  },
] as const;

export default function ComparePage() {
  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100">
      <div className="bg-grid pointer-events-none fixed inset-0 opacity-40" />
      <SiteHeader variant="features" />

      <header className="relative border-b border-white/[0.08]">
        <div className="container mx-auto px-5 py-14 md:px-8 md:py-16">
          <p className="font-mono text-xs uppercase tracking-wider text-slate-500">
            /compare
          </p>
          <h1 className="mt-3 max-w-3xl text-3xl font-semibold tracking-tight text-slate-100 sm:text-4xl">
            LazyBackup vs rsync/cron
          </h1>
          <p className="mt-4 max-w-2xl text-base leading-relaxed text-slate-400">
            LazyBackup is a{" "}
            <strong className="font-medium text-slate-200">
              control plane
            </strong>{" "}
            for From→To transfers across SSH boxes, Docker volumes, database
            dumps, Git, S3, and MCP, with its own streaming deduplicated
            storage. Plain folder jobs still use rsync, or a tar stream over SSH
            to a server without rsync, under the hood.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              href="/#cta"
              className="inline-flex items-center justify-center rounded-xl bg-emerald-500/15 px-5 py-2.5 text-sm font-medium text-emerald-300 ring-1 ring-emerald-500/30 transition hover:bg-emerald-500/25"
            >
              Get started
            </Link>
            <Link
              href="/features"
              className="inline-flex items-center justify-center rounded-xl border border-white/15 px-5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
            >
              Feature reference
            </Link>
            <Link
              href={GITHUB_URL}
              className="inline-flex items-center justify-center rounded-xl border border-white/15 px-5 py-2.5 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </Link>
          </div>
        </div>
      </header>

      <main className="relative">
        <section className="border-b border-white/[0.06] py-14 md:py-16">
          <div className="container mx-auto px-5 md:px-8">
            <h2 className="text-xl font-semibold tracking-tight text-slate-100">
              The wedge
            </h2>
            <p className="mt-2 max-w-2xl text-slate-400">
              Pick LazyBackup when you want UI + schedules + restore for the
              same class of work you already do with SSH and dump scripts.
            </p>
            <div className="mt-10 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {wedge.map((item) => (
                <div
                  key={item.title}
                  className="rounded-2xl border border-white/[0.08] bg-white/[0.02] p-6"
                >
                  <div className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-300 ring-1 ring-emerald-500/20">
                    <item.Icon className="h-5 w-5" />
                  </div>
                  <h3 className="font-semibold text-slate-100">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">
                    {item.desc}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="border-b border-white/[0.06] py-14 md:py-16">
          <div className="container mx-auto px-5 md:px-8">
            <h2 className="text-xl font-semibold tracking-tight text-slate-100">
              Side by side with rsync + cron
            </h2>
            <p className="mt-2 max-w-2xl text-slate-400">
              Honest comparison. LazyBackup does not replace every shell
              pipeline—it packages the operator loop.
            </p>
            <div className="mt-10 overflow-x-auto">
              <table className="w-full min-w-[40rem] border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-white/[0.1]">
                    <th className="py-3 pr-4 font-medium text-slate-500">
                      Topic
                    </th>
                    <th className="py-3 pr-4 font-medium text-slate-500">
                      rsync + cron
                    </th>
                    <th className="py-3 font-medium text-emerald-300/90">
                      LazyBackup
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {vsRsyncRows.map((row) => (
                    <tr
                      key={row.topic}
                      className="border-b border-white/[0.06] align-top"
                    >
                      <th className="py-4 pr-4 font-medium text-slate-200">
                        {row.topic}
                      </th>
                      <td className="py-4 pr-4 text-slate-400">{row.rsync}</td>
                      <td className="py-4 text-slate-300">{row.lazy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        <section className="border-b border-white/[0.06] py-14 md:py-16">
          <div className="container mx-auto max-w-3xl px-5 md:px-8">
            <h2 className="text-xl font-semibold tracking-tight text-slate-100">
              Briefly: Restic, Borg, Duplicati
            </h2>
            <p className="mt-2 text-slate-400">
              Restic and Borg set the standard for deduplicated backups, and
              LazyBackup now stores data the same way underneath. The
              difference is what sits around the store.
            </p>
            <ul className="mt-8 space-y-6">
              {otherTools.map((tool) => (
                <li key={tool.name}>
                  <h3 className="font-semibold text-slate-100">{tool.name}</h3>
                  <p className="mt-2 leading-relaxed text-slate-400">
                    {tool.blurb}
                  </p>
                  {tool.sections?.map((section) => (
                    <div key={section.title} className="mt-5">
                      <h4 className="text-sm font-medium text-slate-200">
                        {section.title}
                      </h4>
                      <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-slate-400 marker:text-slate-600">
                        {section.items.map((item) => (
                          <li key={item}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </li>
              ))}
            </ul>
            <p className="mt-8 rounded-xl border border-white/[0.08] bg-white/[0.02] px-4 py-3 text-sm text-slate-400">
              Running both is still common: Restic or Borg for laptops,
              workstations and whole disks, LazyBackup for servers, Docker
              volumes, database dumps and Git, landing deduplicated in a
              folder, an S3 prefix or a friend&rsquo;s disk.
            </p>
          </div>
        </section>

        <section className="py-14 md:py-16">
          <div className="container mx-auto px-5 text-center md:px-8">
            <h2 className="text-2xl font-semibold tracking-tight text-slate-100">
              Ready to try the control plane?
            </h2>
            <p className="mx-auto mt-3 max-w-lg text-slate-400">
              Deploy with Docker, add an SSH server, and create a From→To job.
              Optional age vault, Status posture, and MCP when you want them.
            </p>
            <div className="mt-8 flex flex-wrap justify-center gap-3">
              <Link
                href="/#cta"
                className="inline-flex rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-500 px-6 py-3 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110"
              >
                Deploy LazyBackup
              </Link>
              <Link
                href="/blog/manage-backups-with-mcp"
                className="inline-flex rounded-xl border border-white/15 px-6 py-3 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
              >
                MCP guide
              </Link>
              <Link
                href="/changelog"
                className="inline-flex rounded-xl border border-white/15 px-6 py-3 text-sm font-medium text-slate-200 transition hover:border-white/25 hover:bg-white/[0.05]"
              >
                Changelog
              </Link>
            </div>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}
