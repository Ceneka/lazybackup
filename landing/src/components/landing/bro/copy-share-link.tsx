"use client";

import { useEffect, useId, useRef, useState } from "react";

type CopyState = "idle" | "copied" | "failed";

/** Read-only link field with a copy button; falls back to selecting the text. */
export function CopyShareLink({ url }: { url: string }) {
  const [state, setState] = useState<CopyState>("idle");
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [state]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setState("copied");
    } catch {
      inputRef.current?.select();
      setState("failed");
    }
  }

  return (
    <div>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor={inputId} className="sr-only">
          Link to the LazyBro download page
        </label>
        <input
          id={inputId}
          ref={inputRef}
          type="text"
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
          className="min-w-0 flex-1 rounded-xl border border-white/15 bg-slate-950/80 px-4 py-3 font-mono text-[13px] text-emerald-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
        />
        <button
          type="button"
          onClick={copy}
          className="inline-flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-r from-emerald-400 to-cyan-400 px-5 py-3 text-sm font-semibold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#070b14]"
        >
          {state === "copied" ? "Copied" : "Copy link"}
        </button>
      </div>
      <p role="status" aria-live="polite" className="mt-2 min-h-5 text-[12px] text-slate-500">
        {state === "copied"
          ? "Link copied to the clipboard."
          : state === "failed"
            ? "Copy isn't available here. The link is selected: press Ctrl+C or Cmd+C."
            : ""}
      </p>
    </div>
  );
}
