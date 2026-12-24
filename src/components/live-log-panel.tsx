"use client"

import { cn } from "@/lib/utils"
import { useEffect, useRef } from "react"

/**
 * Scrolling live log buffer fed by SSE `run.progress` events (or the live
 * `logOutput` returned by GET while a run is active). Auto-scrolls to the
 * newest output unless the user has scrolled up.
 */
export function LiveLogPanel({
  log,
  phase,
  className,
  maxHeightClassName = "max-h-80",
}: {
  log?: string | null
  phase?: string | null
  className?: string
  maxHeightClassName?: string
}) {
  const preRef = useRef<HTMLPreElement | null>(null)
  const pinToBottomRef = useRef(true)

  useEffect(() => {
    const el = preRef.current
    if (!el || !pinToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [log])

  return (
    <div className={cn("space-y-1.5", className)}>
      {phase ? (
        <p className="text-xs text-muted-foreground">
          Phase: <span className="font-medium text-foreground">{phase}</span>
        </p>
      ) : null}
      <pre
        ref={preRef}
        onScroll={(event) => {
          const el = event.currentTarget
          pinToBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 32
        }}
        className={cn(
          "overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-3 font-mono text-xs",
          maxHeightClassName
        )}
      >
        {log?.trim()
          ? log
          : phase
            ? "Waiting for output…"
            : "No live output yet."}
      </pre>
    </div>
  )
}
