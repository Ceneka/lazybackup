"use client"

import { useQueryClient } from "@tanstack/react-query"
import { UploadIcon } from "lucide-react"
import { useRef, useState } from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import { formatBytesShort } from "@/lib/bro/format"
import {
  recoveryKeys,
  uploadRecoveryArchive,
} from "@/lib/hooks/useRecovery"

export function UploadArchivePanel() {
  const queryClient = useQueryClient()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const startUpload = async () => {
    if (!file) return
    setError(null)
    setUploading(true)
    setProgress({ loaded: 0, total: file.size })
    const controller = new AbortController()
    abortRef.current = controller
    try {
      await uploadRecoveryArchive(file, {
        signal: controller.signal,
        onProgress: (loaded, total) => setProgress({ loaded, total }),
      })
      await queryClient.invalidateQueries({ queryKey: recoveryKeys.all })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Couldn’t upload the archive. Try again.")
    } finally {
      abortRef.current = null
      setUploading(false)
    }
  }

  const cancelUpload = () => {
    abortRef.current?.abort()
  }

  const percent =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.loaded / progress.total) * 100))
      : undefined

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Choose a LazyBackup instance archive (<code>lazybackup-instance-*.tar.gz</code> or{" "}
        <code>.tar.gz.age</code>) that you downloaded or copied somewhere safe. It is
        uploaded to this server first; nothing changes until you restart.
      </p>
      <div className="space-y-2">
        <Label htmlFor="recovery-upload-file">Archive file</Label>
        <Input
          ref={inputRef}
          id="recovery-upload-file"
          type="file"
          accept=".gz,.age,application/gzip,application/octet-stream"
          disabled={uploading}
          onChange={(event) => {
            const chosen = event.target.files?.[0] ?? null
            setFile(chosen)
            setError(null)
            setProgress(null)
          }}
        />
        {file ? (
          <p className="text-xs text-muted-foreground">
            {file.name} · {formatBytesShort(file.size)}
          </p>
        ) : null}
      </div>

      {uploading ? (
        <div className="space-y-2">
          <Progress value={percent} aria-label="Upload progress" />
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Uploading {progress ? formatBytesShort(progress.loaded) : "…"}
              {progress?.total ? ` of ${formatBytesShort(progress.total)}` : ""}
              {percent !== undefined ? ` (${percent}%)` : ""}
            </span>
            <Button type="button" size="sm" variant="outline" onClick={cancelUpload}>
              Cancel upload
            </Button>
          </div>
        </div>
      ) : null}

      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {!uploading ? (
        <LoadingButton
          type="button"
          isLoading={false}
          disabled={!file}
          onClick={() => void startUpload()}
        >
          <UploadIcon className="h-4 w-4" />
          Upload archive
        </LoadingButton>
      ) : null}
    </div>
  )
}
