"use client"

import { format } from "date-fns"
import {
  CloudIcon,
  LoaderIcon,
  ServerIcon,
  UploadIcon,
  UsersIcon,
} from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"

import { PageHeader, PageLayout } from "@/components/page-layout"
import { S3StoragePanel, SshServerPanel } from "@/components/recovery/storage-panels"
import { UploadArchivePanel } from "@/components/recovery/upload-panel"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import { QueryState } from "@/components/ui/query-state"
import { Textarea } from "@/components/ui/textarea"
import { formatBytesShort } from "@/lib/bro/format"
import {
  useRecoveryActions,
  useRecoveryState,
  type RecoveryCandidate,
  type RecoveryFetchJob,
  type RecoveryState,
} from "@/lib/hooks/useRecovery"

type SourceKind = "upload" | "s3" | "ssh" | "friend"

function SourceChooser({ onChoose }: { onChoose: (source: SourceKind) => void }) {
  const options: Array<{
    id: SourceKind
    title: string
    description: string
    icon: React.ReactNode
  }> = [
    {
      id: "upload",
      title: "Upload an archive",
      description: "You have the .tar.gz or .tar.gz.age file on this computer.",
      icon: <UploadIcon className="size-5 text-muted-foreground" />,
    },
    {
      id: "s3",
      title: "From S3 storage",
      description: "The archive is in an S3-compatible bucket (MinIO, R2, B2, AWS).",
      icon: <CloudIcon className="size-5 text-muted-foreground" />,
    },
    {
      id: "ssh",
      title: "From a server (SSH)",
      description: "The archive is on a server you can reach over SSH.",
      icon: <ServerIcon className="size-5 text-muted-foreground" />,
    },
    {
      id: "friend",
      title: "From a friend",
      description: "A Bro Space friend stores the archive and you have the recovery kit.",
      icon: <UsersIcon className="size-5 text-muted-foreground" />,
    },
  ]

  return (
    <div className="space-y-4">
      <div className="text-center space-y-2">
        <h2 className="text-base font-semibold">Where is your backup?</h2>
        <p className="text-sm text-muted-foreground max-w-lg mx-auto">
          Recovery runs only on a fresh LazyBackup install (no backups, at most one friend).
          Nothing changes until you restart after the archive is checked.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {options.map((option) => (
          <button
            key={option.id}
            type="button"
            onClick={() => onChoose(option.id)}
            className="flex flex-col gap-2 rounded-lg border bg-card p-4 text-left shadow-xs transition-colors hover:bg-accent/40 hover:border-foreground/20"
          >
            <span className="flex items-center gap-2 text-sm font-semibold">
              {option.icon}
              {option.title}
            </span>
            <span className="text-sm text-muted-foreground">{option.description}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

function KitStep({ busy, onImport }: { busy: boolean; onImport: (kit: string) => void }) {
  const [kit, setKit] = useState("")
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Paste the recovery kit you saved from LazyBackup (Settings → Bro Space → Recovery kit).
        It starts with <code>lbrk1.</code>. This works only on a fresh LazyBackup install.
      </p>
      <div className="space-y-2">
        <Label htmlFor="recovery-kit-input">Recovery kit</Label>
        <Textarea
          id="recovery-kit-input"
          rows={5}
          value={kit}
          onChange={(event) => setKit(event.target.value)}
          className="font-mono text-xs"
          placeholder="lbrk1.…"
        />
      </div>
      <LoadingButton
        type="button"
        isLoading={busy}
        disabled={!kit.trim()}
        onClick={() => onImport(kit.trim())}
      >
        Continue
      </LoadingButton>
    </div>
  )
}

function WaitStep({
  state,
  busy,
  onRequest,
}: {
  state: RecoveryState
  busy: boolean
  onRequest: () => void
}) {
  const friend = state.peer?.name || "your friend"
  const online = Boolean(state.peer?.online)
  return (
    <div className="space-y-3">
      <p className="text-sm">
        {online ? (
          <>{friend}&apos;s LazyBro is online and checking in.</>
        ) : (
          <>Waiting for {friend}&apos;s LazyBro to check in.</>
        )}
      </p>
      <p className="text-sm text-muted-foreground">
        {friend}&apos;s LazyBro must be running, and this instance must be reachable at the
        same address it used before. Then the list of stored backups arrives automatically
        (usually within a minute).
      </p>
      {state.inventory?.requestedAt && !state.inventory.reportedAt ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderIcon className="size-4 shrink-0 animate-spin" />
          Asked {friend}&apos;s app for its list…
        </p>
      ) : null}
      <LoadingButton type="button" variant="outline" isLoading={busy} onClick={onRequest}>
        Ask again
      </LoadingButton>
    </div>
  )
}

function ChooseStep({
  state,
  busy,
  onFetch,
  onRequest,
}: {
  state: RecoveryState
  busy: boolean
  onFetch: (objectKey: string) => void
  onRequest: () => void
}) {
  const friend = state.peer?.name || "your friend"
  if (state.candidates.length === 0) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          {friend} has no instance backups to send yet. Ask the friend to keep the
          list up to date, then try again.
        </p>
        <LoadingButton type="button" variant="outline" isLoading={busy} onClick={onRequest}>
          Ask again
        </LoadingButton>
      </div>
    )
  }
  return (
    <CandidateRows candidates={state.candidates} busy={busy} onFetch={onFetch} />
  )
}

function CandidateRows({
  candidates,
  busy,
  onFetch,
}: {
  candidates: RecoveryCandidate[]
  busy: boolean
  onFetch: (objectKey: string) => void
}) {
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Newest first. Pick the newest complete archive.</p>
      <ul className="divide-y rounded-md border">
        {candidates.map((candidate) => (
          <li key={candidate.objectKey} className="flex items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="truncate font-mono text-xs" title={candidate.objectKey}>
                {candidate.objectKey}
              </p>
              <p className="text-xs text-muted-foreground">
                {candidate.modifiedAt ? format(new Date(candidate.modifiedAt), "PPp") : "Unknown date"}
                {" · "}
                {formatBytesShort(candidate.sizeBytes)}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => onFetch(candidate.objectKey)}
            >
              Fetch
            </Button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function FriendSource({ state }: { state: RecoveryState }) {
  const actions = useRecoveryActions()
  if (!state.peer) {
    return <KitStep busy={actions.importKit.isPending} onImport={(kit) => actions.importKit.mutate(kit)} />
  }
  if (!state.inventory?.reportedAt) {
    return (
      <WaitStep
        state={state}
        busy={actions.requestInventory.isPending}
        onRequest={() => actions.requestInventory.mutate()}
      />
    )
  }
  return (
    <ChooseStep
      state={state}
      busy={actions.fetchArchive.isPending}
      onFetch={(key) => actions.fetchArchive.mutate(key)}
      onRequest={() => actions.requestInventory.mutate()}
    />
  )
}

function TransferStep({
  job,
  state,
  cancelling,
  onCancel,
}: {
  job: RecoveryFetchJob
  state: RecoveryState
  cancelling: boolean
  onCancel: () => void
}) {
  const friend = state.peer?.name || "your friend"
  const filename = job.objectKey.split("/").pop() || job.objectKey
  if (job.source === "friend") {
    const message =
      job.friendStatus === "uploading"
        ? `${friend}'s app is sending the archive…`
        : `Waiting for ${friend}'s app to send the archive. This can take a while if it is offline.`
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Download the archive</CardTitle>
          <CardDescription>Keep this page open while waiting.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="flex items-center gap-2 text-sm">
            <LoaderIcon className="size-4 shrink-0 animate-spin" />
            {message}
          </p>
          <p className="text-xs text-muted-foreground">
            Archive: <code className="break-all">{filename}</code>
          </p>
          <Button type="button" variant="outline" disabled={cancelling} onClick={onCancel}>
            Cancel
          </Button>
        </CardContent>
      </Card>
    )
  }

  const total = job.totalBytes ?? 0
  const percent = total > 0 ? Math.min(100, Math.round((job.bytesDownloaded / total) * 100)) : undefined
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Download the archive</CardTitle>
        <CardDescription>
          The archive is streamed to this server. Keep this page open.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="truncate font-mono text-xs" title={job.objectKey}>
          {filename}
        </p>
        <Progress value={percent} aria-label="Download progress" />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            Downloaded {formatBytesShort(job.bytesDownloaded)}
            {total > 0 ? ` of ${formatBytesShort(total)}` : ""}
            {percent !== undefined ? ` (${percent}%)` : ""}
          </span>
          <Button type="button" variant="outline" size="sm" disabled={cancelling} onClick={onCancel}>
            Cancel download
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

function ArchiveStep({
  job,
  state,
  busy,
  discarding,
  stageError,
  onStage,
  onDiscard,
}: {
  job: RecoveryFetchJob
  state: RecoveryState
  busy: boolean
  discarding: boolean
  stageError: string | null
  onStage: (passphrase: string | undefined) => void
  onDiscard: () => void
}) {
  const [passphrase, setPassphrase] = useState("")
  const filename = job.objectKey.split("/").pop() || job.objectKey
  const fromFriend = job.source === "friend"
  const fromLabel = fromFriend
    ? state.peer?.name || "your friend"
    : job.source === "s3"
      ? "S3 storage"
      : job.source === "ssh"
        ? "the SSH server"
        : "the uploaded file"

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Open the archive</CardTitle>
        <CardDescription>
          <code className="break-all">{filename}</code> from {fromLabel} is ready
          {job.sizeBytes ? ` (${formatBytesShort(job.sizeBytes)})` : ""}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {job.encrypted ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Enter the archive passphrase you set on the instance backup. It is needed to
              open the archive; it is not stored anywhere.
            </p>
            <div className="space-y-2">
              <Label htmlFor="archive-passphrase">Archive passphrase</Label>
              <Input
                id="archive-passphrase"
                type="password"
                autoComplete="off"
                value={passphrase}
                onChange={(event) => setPassphrase(event.target.value)}
              />
            </div>
            <LoadingButton
              type="button"
              isLoading={busy}
              disabled={!passphrase || discarding}
              onClick={() => onStage(passphrase)}
            >
              Open archive
            </LoadingButton>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              This archive is not passphrase-wrapped. LazyBackup will check it and prepare
              the database inside it.
            </p>
            <LoadingButton
              type="button"
              isLoading={busy}
              disabled={discarding}
              onClick={() => onStage(undefined)}
            >
              Open archive
            </LoadingButton>
          </div>
        )}

        {stageError ? (
          <Alert variant="destructive">
            <AlertDescription>{stageError}</AlertDescription>
          </Alert>
        ) : null}

        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || discarding}
            onClick={onDiscard}
          >
            Choose another archive
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

function DoneStep({ state }: { state: RecoveryState }) {
  const marker = state.staged
  let from = state.peer?.name || "your friend"
  if (marker?.source === "upload") from = marker.objectKey;
  else if (marker?.source === "s3") from = `S3 storage (${marker.objectKey})`;
  else if (marker?.source === "ssh") from = `the SSH server (${marker.objectKey})`;
  return (
    <div className="space-y-3">
      <p className="text-sm">
        The archive is ready. LazyBackup will switch to it on its next start.
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        <li>Restart LazyBackup (for example, <code>docker restart lazybackup</code>, or restart the process).</li>
        <li>Log in with your old app password afterwards.</li>
        <li>Check your backups and friends in Settings → Bro Space.</li>
      </ol>
      {marker ? (
        <p className="text-xs text-muted-foreground">
          Staged {format(new Date(marker.stagedAt), "PPp")} from {from}.
          Your previous database is kept next to the data file as <code>*.pre-restore-*</code>.
        </p>
      ) : null}
    </div>
  )
}

function RecoverContent({ state }: { state: RecoveryState }) {
  const actions = useRecoveryActions()
  const [view, setView] = useState<SourceKind | null>(state.peer ? "friend" : null)
  const blocked = state.hasBackupConfigs || (!state.fresh && !state.peer)
  const jobId = state.fetchJob?.id ?? null
  // A failed passphrase belongs to one archive; drop it when the archive changes.
  useEffect(() => {
    actions.stage.reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])

  if (blocked) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">This instance already has data</CardTitle>
          <CardDescription>
            Recovery runs only on a fresh LazyBackup install, with no friends or backups
            configured. This instance is not empty, so nothing will be changed here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings?tab=bro">Go to Settings → Bro Space</Link>
          </Button>
        </CardContent>
      </Card>
    )
  }

  if (state.staged) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Restart to finish</CardTitle>
        </CardHeader>
        <CardContent>
          <DoneStep state={state} />
        </CardContent>
      </Card>
    )
  }

  const job = state.fetchJob
  const active =
    job && (job.status === "requesting" || job.status === "waiting" || job.status === "downloading")
  const ready = job?.status === "ready"

  const heading: Record<SourceKind, string> = {
    upload: "Upload an archive",
    s3: "From S3 storage",
    ssh: "From a server (SSH)",
    friend: "From a friend",
  }

  return (
    <div className="space-y-3">
      {active && job ? (
        <TransferStep
          job={job}
          state={state}
          cancelling={actions.cancel.isPending}
          onCancel={() => actions.cancel.mutate()}
        />
      ) : null}
      {ready && job ? (
        <ArchiveStep
          key={job.id}
          job={job}
          state={state}
          busy={actions.stage.isPending}
          discarding={actions.discard.isPending}
          stageError={actions.stage.error instanceof Error ? actions.stage.error.message : null}
          onStage={(passphrase) => actions.stage.mutate(passphrase)}
          onDiscard={() => actions.discard.mutate()}
        />
      ) : null}

      {!active && job?.status === "failed" && job.error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{job.error}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={actions.discard.isPending}
              onClick={() => actions.discard.mutate()}
            >
              Dismiss
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <div className={active || ready ? "hidden" : undefined}>
        {view === null ? (
          <SourceChooser onChoose={setView} />
        ) : (
          <Card>
            <CardHeader className="flex flex-row items-start justify-between gap-3 space-y-0">
              <CardTitle className="text-base leading-snug">{heading[view]}</CardTitle>
              <Button type="button" variant="ghost" size="sm" onClick={() => setView(null)}>
                Other ways
              </Button>
            </CardHeader>
            <CardContent>
              {view === "upload" ? <UploadArchivePanel /> : null}
              {view === "s3" ? <S3StoragePanel /> : null}
              {view === "ssh" ? <SshServerPanel /> : null}
              {view === "friend" ? <FriendSource state={state} /> : null}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  )
}

export default function RecoverPage() {
  const state = useRecoveryState()
  return (
    <PageLayout>
      <PageHeader
        title="Recover from a backup"
        description="Rebuild a lost LazyBackup instance from an encrypted instance backup: upload the file, read it from S3 or an SSH server, or use a Bro Space friend's copy."
      />
      <QueryState query={state} dataLabel="recovery status">
        {state.data ? <RecoverContent state={state.data} /> : null}
      </QueryState>
    </PageLayout>
  )
}
