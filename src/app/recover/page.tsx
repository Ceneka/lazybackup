"use client"

import { format } from "date-fns"
import { CheckCircle2Icon, CircleIcon, LoaderIcon } from "lucide-react"
import Link from "next/link"
import { useState } from "react"

import { PageHeader, PageLayout } from "@/components/page-layout"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { QueryState } from "@/components/ui/query-state"
import { Textarea } from "@/components/ui/textarea"
import { formatBytesShort } from "@/lib/bro/format"
import {
  useRecoveryActions,
  useRecoveryState,
  type RecoveryCandidate,
  type RecoveryState,
} from "@/lib/hooks/useRecovery"
import { cn } from "@/lib/utils"

type StepId = 1 | 2 | 3 | 4 | 5

const STEP_TITLES: Record<StepId, string> = {
  1: "Paste your recovery kit",
  2: "Wait for your friend's app",
  3: "Choose a backup and download it",
  4: "Enter the archive passphrase",
  5: "Restart to finish",
}

/** Which step the page is on, derived from the server state alone. */
function currentStep(state: RecoveryState): StepId {
  if (state.staged) return 5
  if (!state.peer) return 1
  if (state.fetchJob?.status === "ready") return 4
  if (!state.inventory?.reportedAt) return 2
  return 3
}

function StepBadge({ step, active, done }: { step: StepId; active: boolean; done: boolean }) {
  if (done) return <CheckCircle2Icon className="size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
  if (active) return <CircleIcon className="size-5 shrink-0 text-primary" />
  return <CircleIcon className="size-5 shrink-0 text-muted-foreground/50" aria-label={`Step ${step}`} />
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
  const job = state.fetchJob
  const friend = state.peer?.name || "your friend"
  const fetching = job?.status === "requesting" || job?.status === "waiting"

  if (fetching) {
    const message =
      job?.friendStatus === "uploading"
        ? `${friend}'s app is sending the archive…`
        : `Waiting for ${friend}'s app to send the archive. This can take a while if it is offline.`
    return (
      <div className="space-y-2">
        <p className="flex items-center gap-2 text-sm">
          <LoaderIcon className="size-4 shrink-0 animate-spin" />
          {message}
        </p>
        <p className="text-xs text-muted-foreground">
          Archive: <code className="break-all">{job?.objectKey.split("/").pop()}</code>
        </p>
      </div>
    )
  }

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
    <div className="space-y-3">
      {job?.status === "failed" ? (
        <p role="alert" className="text-sm text-destructive">
          The last download failed: {job.error}
        </p>
      ) : null}
      <ul className="divide-y rounded-md border">
        {state.candidates.map((candidate: RecoveryCandidate) => (
          <li key={candidate.objectKey} className="flex items-center justify-between gap-3 p-3">
            <div className="min-w-0">
              <p className="truncate font-mono text-xs" title={candidate.objectKey}>{candidate.objectKey}</p>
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

function PassphraseStep({ busy, onStage }: { busy: boolean; onStage: (passphrase: string) => void }) {
  const [passphrase, setPassphrase] = useState("")
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        Enter the archive passphrase you set on the instance backup. It is needed to open the
        archive; it is not stored anywhere.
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
        disabled={!passphrase}
        onClick={() => onStage(passphrase)}
      >
        Open archive
      </LoadingButton>
    </div>
  )
}

function DoneStep({ state }: { state: RecoveryState }) {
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
      {state.staged ? (
        <p className="text-xs text-muted-foreground">
          Staged {format(new Date(state.staged.stagedAt), "PPp")} from {state.peer?.name || "your friend"}.
          Your previous database is kept next to the data file as <code>*.pre-restore-*</code>.
        </p>
      ) : null}
    </div>
  )
}

function RecoverContent({ state }: { state: RecoveryState }) {
  const actions = useRecoveryActions()
  const step = currentStep(state)
  const blocked = state.hasBackupConfigs || (!state.fresh && !state.peer)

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

  const bodies: Record<StepId, React.ReactNode> = {
    1: (
      <KitStep busy={actions.importKit.isPending} onImport={(kit) => actions.importKit.mutate(kit)} />
    ),
    2: (
      <WaitStep
        state={state}
        busy={actions.requestInventory.isPending}
        onRequest={() => actions.requestInventory.mutate()}
      />
    ),
    3: (
      <ChooseStep
        state={state}
        busy={actions.fetchArchive.isPending}
        onFetch={(key) => actions.fetchArchive.mutate(key)}
        onRequest={() => actions.requestInventory.mutate()}
      />
    ),
    4: (
      <PassphraseStep busy={actions.stage.isPending} onStage={(p) => actions.stage.mutate(p)} />
    ),
    5: <DoneStep state={state} />,
  }

  const steps: StepId[] = [1, 2, 3, 4, 5]
  return (
    <ol className="space-y-3">
      {steps.map((id) => {
        const active = id === step
        const done = id < step
        return (
          <li key={id}>
            <Card className={cn(!active && "opacity-80")}>
              <CardHeader className="flex flex-row items-center gap-3 space-y-0">
                <StepBadge step={id} active={active} done={done} />
                <CardTitle className="min-w-0 flex-1 text-base leading-snug">
                  {id}. {STEP_TITLES[id]}
                </CardTitle>
                {done ? <Badge variant="success">Done</Badge> : null}
              </CardHeader>
              {active ? <CardContent>{bodies[id]}</CardContent> : null}
            </Card>
          </li>
        )
      })}
    </ol>
  )
}

export default function RecoverPage() {
  const state = useRecoveryState()
  return (
    <PageLayout>
      <PageHeader
        title="Recover from a friend"
        description="Rebuild a lost LazyBackup instance from the encrypted instance backup your Bro Space friend keeps for you."
      />
      <QueryState query={state} dataLabel="recovery status">
        {state.data ? <RecoverContent state={state.data} /> : null}
      </QueryState>
    </PageLayout>
  )
}
