"use client";

import { motion, useReducedMotion } from "motion/react";

const sources = [
  { name: "postgres · app", size: "1.2 GB" },
  { name: "photos", size: "38 GB" },
  { name: "gitea volume", size: "640 MB" },
] as const;

const blobs = [
  { name: "app.sql.gz.age", size: "1.2 GB" },
  { name: "photos.tar.gz.age", size: "38 GB" },
  { name: "gitea.tar.gz.age", size: "640 MB" },
] as const;

function LockIcon({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      className={className}
      aria-hidden
    >
      <rect x="3" y="7" width="10" height="7" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function Packet({ delay, reduce }: { delay: number; reduce: boolean | null }) {
  if (reduce) return null;
  return (
    <motion.span
      className="absolute top-1/2 -mt-2.5 flex h-5 items-center gap-1 rounded-md border border-amber-300/30 bg-amber-300/10 px-1.5 font-mono text-[9px] text-amber-200 shadow-[0_0_12px_rgba(252,211,77,0.25)]"
      initial={{ left: "0%", opacity: 0 }}
      animate={{ left: ["0%", "78%"], opacity: [0, 1, 1, 0] }}
      transition={{
        duration: 2.8,
        delay,
        repeat: Infinity,
        repeatDelay: 1.4,
        ease: "easeInOut",
        times: [0, 0.15, 0.85, 1],
      }}
    >
      <LockIcon className="h-2.5 w-2.5" />
      age
    </motion.span>
  );
}

export function BroHeroDiagram() {
  const reduce = useReducedMotion();

  return (
    <div className="relative">
      <div
        className="pointer-events-none absolute -inset-6 rounded-[2rem] bg-gradient-to-br from-emerald-500/15 via-cyan-500/5 to-amber-400/10 blur-2xl"
        aria-hidden
      />
      <div className="relative rounded-3xl border border-white/10 bg-slate-950/70 p-5 shadow-2xl shadow-black/40 backdrop-blur sm:p-6">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,1fr)] items-stretch gap-3">
          {/* Your server */}
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-3">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-emerald-300/80">
              Your server
            </p>
            <p className="mt-1 text-sm font-medium text-slate-100">LazyBackup</p>
            <ul className="mt-3 space-y-1.5">
              {sources.map((s) => (
                <li
                  key={s.name}
                  className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/80 px-2 py-1.5 text-[11px]"
                >
                  <span className="truncate text-slate-300">{s.name}</span>
                  <span className="shrink-0 font-mono text-[10px] text-slate-500">{s.size}</span>
                </li>
              ))}
            </ul>
            <p className="mt-3 flex items-center gap-1.5 text-[10px] text-emerald-300/90">
              <LockIcon className="h-3 w-3" />
              encrypted before it leaves
            </p>
          </div>

          {/* The wire */}
          <div className="flex flex-col justify-center">
            <div className="relative h-16">
              <svg
                className="absolute inset-0 h-full w-full"
                viewBox="0 0 100 64"
                preserveAspectRatio="none"
                aria-hidden
              >
                <line
                  x1="0"
                  y1="32"
                  x2="100"
                  y2="32"
                  stroke="rgba(148,163,184,0.25)"
                  strokeWidth="1"
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1="0"
                  y1="32"
                  x2="100"
                  y2="32"
                  stroke="rgba(52,211,153,0.7)"
                  strokeWidth="1.5"
                  strokeDasharray="4 10"
                  vectorEffect="non-scaling-stroke"
                  className="flow-dash"
                />
              </svg>
              <Packet delay={0} reduce={reduce} />
              <Packet delay={1.4} reduce={reduce} />
            </div>
            <p className="text-center font-mono text-[10px] leading-snug text-slate-500">
              mailbox sync
              <br />
              <span className="text-slate-400">offline? it waits</span>
            </p>
          </div>

          {/* Friend */}
          <div className="rounded-2xl border border-amber-300/15 bg-amber-300/[0.03] p-3">
            <p className="font-mono text-[10px] uppercase tracking-[0.18em] text-amber-200/80">
              Friend&rsquo;s place
            </p>
            <p className="mt-1 text-sm font-medium text-slate-100">LazyBro</p>
            <ul className="mt-3 space-y-1.5">
              {blobs.map((b, i) => (
                <motion.li
                  key={b.name}
                  className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/80 px-2 py-1.5 font-mono text-[10px]"
                  initial={reduce ? false : { opacity: 0.35 }}
                  animate={reduce ? undefined : { opacity: [0.35, 1, 1] }}
                  transition={{ duration: 4.2, delay: 0.8 + i * 1.4, repeat: Infinity }}
                >
                  <span className="flex min-w-0 items-center gap-1 text-amber-100/80">
                    <LockIcon className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{b.name}</span>
                  </span>
                </motion.li>
              ))}
            </ul>
            <div className="mt-3">
              <div className="flex justify-between text-[10px] text-slate-500">
                <span>lending</span>
                <span className="font-mono">40 / 100 GB</span>
              </div>
              <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-white/10">
                <div className="h-full w-[40%] rounded-full bg-gradient-to-r from-amber-300 to-emerald-300" />
              </div>
            </div>
          </div>
        </div>

        <div className="mt-4 grid gap-2 text-[11px] sm:grid-cols-3">
          <p className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-slate-400">
            <span className="text-slate-200">No open ports</span> on their side: LazyBro dials out.
          </p>
          <p className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-slate-400">
            <span className="text-slate-200">They can&rsquo;t read it.</span> Keys never leave your server.
          </p>
          <p className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-slate-400">
            <span className="text-slate-200">Restore anytime</span> while their LazyBro is on.
          </p>
        </div>
      </div>
    </div>
  );
}
