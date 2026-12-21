"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { DetailActionButton } from "@/components/ui/detail-actions"
import {
  verifyBackupDedup,
  type DedupVerifyResponse,
} from "@/lib/hooks/useDedupVerify"
import { formatBytes } from "@/lib/utils"
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ScanSearchIcon,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"

type VerifyMode = "quick" | "deep"

function issueTone(severity: string): "destructive" | "warning" {
  return severity === "error" ? "destructive" : "warning"
}

function VerifyBody({ response }: { response: DedupVerifyResponse }) {
  if (!response.supported) {
    return (
      <Alert>
        <AlertTriangleIcon className="h-4 w-4" />
        <AlertTitle>Verification not available</AlertTitle>
        <AlertDescription>
          {response.reason || "This backup cannot be verified."}
        </AlertDescription>
      </Alert>
    )
  }
  const result = response.result
  if (!result) {
    return (
      <Alert>
        <AlertTitle>No result</AlertTitle>
        <AlertDescription>The verification returned no result.</AlertDescription>
      </Alert>
    )
  }
  const issues = result.issues
  return (
    <div className="space-y-3">
      {result.ok ? (
        <Alert>
          <CheckCircle2Icon className="h-4 w-4" />
          <AlertTitle>Verification passed</AlertTitle>
          <AlertDescription>
            {result.readData
              ? "Every manifest, index, pack hash and chunk blob checked. Restores still re-check each archive's content hash."
              : "Manifests, indexes and chunk locations are consistent. Run a deep check to read every pack."}
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="destructive">
          <AlertTriangleIcon className="h-4 w-4" />
          <AlertTitle>
            Verification found {result.errorCount} problem
            {result.errorCount === 1 ? "" : "s"}
          </AlertTitle>
          <AlertDescription>
            Restore may fail or return wrong data for affected backups. Do not
            delete old versions or packs until this is investigated.
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={result.ok ? "success" : "destructive"}>
          {result.ok ? "OK" : "Failed"}
        </Badge>
        <Badge variant="muted">{result.readData ? "Deep check" : "Quick check"}</Badge>
        <span className="text-xs text-muted-foreground">
          {result.manifests.count} manifest{result.manifests.count === 1 ? "" : "s"} ·{" "}
          {result.chunks.live} live chunk{result.chunks.live === 1 ? "" : "s"} ·{" "}
          {result.packs.count} pack{result.packs.count === 1 ? "" : "s"} (
          {formatBytes(result.packs.bytes)})
          {result.warningCount > 0
            ? ` · ${result.warningCount} warning${result.warningCount === 1 ? "" : "s"}`
            : ""}
        </span>
      </div>

      {response.ignoredHistoryRuns > 0 ? (
        <p className="text-xs text-muted-foreground">
          {response.ignoredHistoryRuns} history run
          {response.ignoredHistoryRuns === 1 ? "" : "s"} point outside the
          current destination and were not checked.
        </p>
      ) : null}

      {issues.length > 0 ? (
        <ul className="max-h-[40vh] space-y-1.5 overflow-y-auto pr-1">
          {issues.map((issue, index) => (
            <li
              key={`${issue.code}-${issue.object ?? ""}-${index}`}
              className="rounded-md border p-2 text-sm"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={issueTone(issue.severity)}>{issue.severity}</Badge>
                <span className="font-mono text-xs text-muted-foreground">
                  {issue.code}
                </span>
                {issue.object ? (
                  <span className="break-all font-mono text-xs">{issue.object}</span>
                ) : null}
              </div>
              <p className="mt-1 break-words text-xs text-muted-foreground">
                {issue.message}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * "Verify" action tile + dialog: runs a read-only quick or deep integrity
 * check of a deduplicated backup destination.
 */
export function DedupVerifyButton({ backupId }: { backupId: string }) {
  const [open, setOpen] = useState(false)
  const [response, setResponse] = useState<DedupVerifyResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<VerifyMode | null>(null)
  const autoRanRef = useRef(false)

  const run = async (nextMode: VerifyMode) => {
    setMode(nextMode)
    setError(null)
    try {
      setResponse(await verifyBackupDedup(backupId, nextMode === "deep"))
    } catch (caught) {
      setResponse(null)
      setError(caught instanceof Error ? caught.message : "Verification failed")
    } finally {
      setMode(null)
    }
  }

  useEffect(() => {
    if (open && !autoRanRef.current) {
      autoRanRef.current = true
      void run("quick")
    }
    // Only auto-run once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  return (
    <>
      <DetailActionButton
        type="button"
        variant="secondary"
        onClick={() => {
          autoRanRef.current = false
          setResponse(null)
          setError(null)
          setOpen(true)
        }}
        disabled={!backupId}
      >
        <ScanSearchIcon />
        Verify
      </DetailActionButton>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>Verify deduplicated storage</DialogTitle>
            <DialogDescription>
              Read-only check of manifests, indexes, packs and chunks. A quick
              check reads metadata only; a deep check also reads every pack once
              and verifies its SHA-256 and every chunk blob. Nothing is changed.
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void run("quick")}
              disabled={mode !== null}
            >
              {mode === "quick" ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCwIcon className="h-3.5 w-3.5" />
              )}
              <span className="ml-1">Quick check</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void run("deep")}
              disabled={mode !== null}
            >
              {mode === "deep" ? (
                <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ScanSearchIcon className="h-3.5 w-3.5" />
              )}
              <span className="ml-1">Deep check</span>
            </Button>
          </div>

          {mode !== null ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2Icon className="h-4 w-4 animate-spin" />
              {mode === "deep"
                ? "Reading every pack and verifying hashes…"
                : "Checking manifests, indexes and chunk locations…"}
            </div>
          ) : error ? (
            <Alert variant="destructive">
              <AlertTriangleIcon className="h-4 w-4" />
              <AlertTitle>Could not verify storage</AlertTitle>
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : response ? (
            <VerifyBody response={response} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
