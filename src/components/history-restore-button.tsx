"use client"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LoadingButton } from "@/components/ui/loading-button"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  sourceEndpointName,
  sourcePathLabel,
} from "@/lib/backup/endpoint-display"
import {
  canRestoreBackup,
  restoreEligibilityFromHistory,
} from "@/lib/backup/restore-eligibility"
import {
  defaultRestoreTargetMode,
  initialRestoreTarget,
  restoreModeDescription,
  restoreModeLabel,
  restoreNeedsOverwriteConfirm,
  restoreNeedsRetargetConfirm,
  restoreOverwriteConfirmLabel,
  restoreSupportsTargetModes,
  restoreTargetContainerWarning,
  type RestoreTargetMode,
} from "@/lib/backup/restore-defaults"
import { DatabaseRestoreFields } from "@/components/database-restore-fields"
import {
  databaseDefaultsFromEntry,
  databaseTargetFromForm,
  defaultCreateDatabase,
  databaseConnectionFormIssue,
  initialDatabaseConnectionForm,
  type DatabaseConnectionFormValues,
} from "@/lib/backup/database-restore-form"
import {
  databaseTargetIsRetarget,
  type RestoreDatabaseTarget,
} from "@/lib/backup/database-restore-target"
import { isChangedArtifactMessage } from "@/lib/backup/changed-artifact-text"
import {
  deliveryErrorFor,
  deriveDeliveryState,
  peerIdForHistoryRow,
} from "@/lib/backup/delivery-state"
import { LiveLogPanel } from "@/components/live-log-panel"
import { useRestoreBackupHistory } from "@/lib/hooks/useHistory"
import { useLiveRunLog } from "@/lib/hooks/useLiveRunLog"
import { usePeers } from "@/lib/hooks/usePeers"
import { useCancelRestore, useRestoreRun } from "@/lib/hooks/useRestores"
import { useServers } from "@/lib/hooks/useServers"
import {
  friendAppKind,
  friendIsOnline,
  formatElapsed,
  RECALL_CLOSE_HINT_AFTER_MS,
  recallWaitClock,
  resolveFriendName,
  resolvePeer,
  restorePreflightCopy,
  restoreRecallPollPayload,
  restoreStages,
  restoreWaitingCopy,
  shouldStopRecallPolling,
} from "@/lib/peer/friend-copy"
import { PEER_RECALL_WAITING_MESSAGE } from "@/lib/peer/recall-pending"
import { cn, formatBytes } from "@/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { format } from "date-fns"
import { AlertTriangleIcon, CheckCircle2Icon, RotateCcwIcon } from "lucide-react"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"

const LOCAL_HOST_VALUE = "local"

export type HistoryRestoreEntry = {
  id: string
  startTime?: string | null
  totalSize?: number | null
  status?: string | null
  artifactPath?: string | null
  /** Raw run snapshot JSON (no secrets); used to detect encrypted dedup runs. */
  configSnapshot?: string | null
  artifactRemoved?: boolean | null
  artifactRemovedReason?: string | null
  mailboxPending?: boolean | null
  deliveryState?: string | null
  deliveryError?: string | null
  mailboxError?: string | null
  /** Contract C5 (optional until restore-core lands): defaults from the run. */
  restoreDefaults?: {
    targetPath: string | null
    targetServerId: string | null
    databaseName: string | null
    volumeName: string | null
    configChangedSinceRun: boolean
    databaseConnection?: {
      engine: string | null
      client: string | null
      container: string | null
      host: string | null
      port: number | null
      user: string | null
      hasSavedPassword?: boolean
    } | null
  } | null
  backupConfig?: {
    id?: string | null
    name?: string | null
    sourceType?:
      | "path"
      | "docker_volume"
      | "database"
      | "lazybackup_instance"
      | "git_repo"
      | null
    sourceKind?: "local" | "server" | "s3" | "git" | null
    sourcePath?: string | null
    destinationKind?: "local" | "server" | "s3" | "peer" | null
    destinationPath?: string | null
    destinationPeerId?: string | null
    destinationPeer?: {
      id?: string | null
      name: string
      kind?: "lazybro" | "lazybackup" | null
      remoteBaseUrl?: string | null
      online?: boolean | null
      lastSeenAt?: string | null
    } | null
    dbEngine?: string | null
    dbClient?: string | null
    dbContainer?: string | null
    dbHost?: string | null
    dbPort?: number | null
    dbUser?: string | null
    hasDbPassword?: boolean
    server?: { id?: string | null; name: string; authType?: string | null } | null
    destinationServer?: { id?: string | null; name: string; authType?: string | null } | null
    sourceS3Profile?: { name: string } | null
    destinationS3Profile?: { name: string } | null
    sourceGitRepo?: { name: string } | null
  } | null
}

/** Outcome shown persistently on the detail page after a restore attempt. */
export type HistoryRestoreResult = {
  status: "success" | "failed"
  message: string
  log?: string
}

type RestoreMutationData = {
  database?: string
  targetPath?: string
  volumeName?: string
  /** `restore_runs` id for the stored attempt (when recording worked). */
  restoreId?: string
  log?: string
  status?: "ok" | "running" | "waiting"
  recallId?: string
  message?: string
}

type RestoreRequestPayload = {
  id: string
  allowRetarget: boolean
  targetServerId?: string
  databaseName?: string
  databaseTarget?: RestoreDatabaseTarget
  createDatabase?: boolean
  targetPath?: string
  volumeName?: string
  includePaths?: string[]
  acceptChangedArtifact?: boolean
  retry?: boolean
  wait?: boolean
}

type HistoryRestoreButtonProps = {
  entry: HistoryRestoreEntry
  /** Compact list trigger, larger detail trigger, or icon only (named by aria-label). */
  size?: "sm" | "default" | "icon"
  variant?: "ghost" | "outline" | "secondary"
  className?: string
  /** Custom trigger (e.g. DetailActionButton). Defaults to a compact Button. */
  children?: ReactNode
  onRestored?: (result: HistoryRestoreResult) => void
  /** Controlled open state (used by the file browser's "Restore selected…"). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Selective restore paths; shown in the dialog and sent as includePaths. */
  includePaths?: string[]
  /** Hide the default trigger when opened programmatically. */
  hideTrigger?: boolean
}

export function HistoryRestoreButton({
  entry,
  size = "sm",
  variant = "ghost",
  className,
  children,
  onRestored,
  open: controlledOpen,
  onOpenChange,
  includePaths,
  hideTrigger = false,
}: HistoryRestoreButtonProps) {
  const restoreMutation = useRestoreBackupHistory()
  const serversQuery = useServers()
  const peersQuery = usePeers()
  const peers = peersQuery.data?.peers || []
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = useCallback(
    (next: boolean) => {
      setInternalOpen(next)
      onOpenChange?.(next)
    },
    [onOpenChange]
  )
  const selectedPaths = includePaths?.length ? includePaths : null
  const [activeRestoreId, setActiveRestoreId] = useState<string | null>(null)
  const activeRestoreQuery = useRestoreRun(activeRestoreId)
  const activeLiveLog = useLiveRunLog("restore", activeRestoreId)
  const cancelRestoreMutation = useCancelRestore()
  const payloadRef = useRef<RestoreRequestPayload | null>(null)
  const sourceType = entry.backupConfig?.sourceType || "path"
  const isDatabase = sourceType === "database"
  const isPath = sourceType === "path"
  const isGit = sourceType === "git_repo"
  /** The run's original target: path, database name, or volume name. */
  const originalTarget = isDatabase
    ? entry.restoreDefaults?.databaseName || entry.backupConfig?.sourcePath || ""
    : isGit
      ? entry.restoreDefaults?.targetPath || ""
      : isPath
        ? entry.restoreDefaults?.targetPath || entry.backupConfig?.sourcePath || ""
        : entry.restoreDefaults?.volumeName || entry.backupConfig?.sourcePath || ""
  const dbDefaults = databaseDefaultsFromEntry(entry)
  const dbEngine = dbDefaults.engine ?? entry.backupConfig?.dbEngine ?? "postgres"
  const showDbConnection = isDatabase && dbEngine !== "sqlite"
  const [stamp, setStamp] = useState(() => new Date())
  const [targetMode, setTargetMode] = useState<RestoreTargetMode>(() =>
    defaultRestoreTargetMode(entry.backupConfig?.sourceType)
  )
  const [targetName, setTargetName] = useState(() =>
    initialRestoreTarget({
      sourceType: entry.backupConfig?.sourceType,
      mode: defaultRestoreTargetMode(entry.backupConfig?.sourceType),
      originalTarget,
      now: stamp,
    })
  )
  const [dbForm, setDbForm] = useState<DatabaseConnectionFormValues>(() =>
    initialDatabaseConnectionForm(dbDefaults)
  )
  const [connectionExpanded, setConnectionExpanded] = useState(false)
  const [createDatabaseChoice, setCreateDatabaseChoice] = useState<
    boolean | null
  >(null)
  const [waitingForBro, setWaitingForBro] = useState(false)
  const [recallStartedAt, setRecallStartedAt] = useState<number | null>(null)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [timedOut, setTimedOut] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoredTarget, setRestoredTarget] = useState<string | null>(null)
  const [retargetAcknowledged, setRetargetAcknowledged] = useState(false)
  const [overwriteAcknowledged, setOverwriteAcknowledged] = useState(false)
  const [changedAccepted, setChangedAccepted] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const inFlightRef = useRef(false)
  const waitingForBroRef = useRef(false)
  const recallStartedAtRef = useRef<number | null>(null)
  const defaultsAppliedFor = useRef<string | null>(null)

  const sourceKind = entry.backupConfig?.sourceKind || "server"
  const originalServerId = entry.backupConfig?.server?.id || ""
  const showHostPicker = sourceKind !== "s3"
  const defaultHostValue =
    sourceKind === "local" || sourceKind === "git"
      ? LOCAL_HOST_VALUE
      : originalServerId || LOCAL_HOST_VALUE
  const [targetHost, setTargetHost] = useState(defaultHostValue)
  const [containerTargetCheckPath, setContainerTargetCheckPath] = useState("")

  // Folded for an unchanged target; open as soon as another host is chosen.
  useEffect(() => {
    setConnectionExpanded(targetHost !== defaultHostValue)
  }, [targetHost, defaultHostValue])

  const peerId = peerIdForHistoryRow({
    artifactPath: entry.artifactPath,
    destinationPeerId: entry.backupConfig?.destinationPeerId,
    destinationPeer: entry.backupConfig?.destinationPeer,
  })
  const isPeerRun = Boolean(peerId)
  const peer = resolvePeer(peers, peerId)
  const friendName = resolveFriendName(peers, peerId)
  const friendKind = peer ? friendAppKind(peer) : null
  const friendOnline = friendIsOnline(peer)
  const deliveryState = deriveDeliveryState({
    status: entry.status,
    deliveryState: entry.deliveryState,
    mailboxPending: entry.mailboxPending,
    deliveryError: entry.deliveryError,
    mailboxError: entry.mailboxError,
    artifactPath: entry.artifactPath,
    artifactRemoved: entry.artifactRemoved,
    destinationKind: entry.backupConfig?.destinationKind,
  })
  const deliveryError = deliveryErrorFor({
    deliveryError: entry.deliveryError,
    mailboxError: entry.mailboxError,
  })
  const preflight = isPeerRun
    ? restorePreflightCopy({
        friendName,
        kind: friendKind,
        online: friendOnline,
        waitingForDelivery: deliveryState === "waiting",
      })
    : null
  const stages = restoreStages(friendName, friendKind)
  const waitingCopy = restoreWaitingCopy({
    friendName,
    kind: friendKind,
    online: friendOnline,
    elapsedMs,
  })

  const eligible = canRestoreBackup(restoreEligibilityFromHistory(entry))

  // Contract C5: prefill from the run itself (not today's live config), and
  // pick the safe default: paths get a fresh `<source>-restore-<stamp>` copy,
  // databases get `<name>_restore_<yyyymmdd>`, volumes keep their original.
  useEffect(() => {
    const now = new Date()
    const mode = defaultRestoreTargetMode(sourceType)
    setStamp(now)
    setTargetMode(mode)
    setTargetName(
      initialRestoreTarget({
        sourceType,
        mode,
        originalTarget,
        now,
      })
    )
    setDbForm(initialDatabaseConnectionForm(databaseDefaultsFromEntry(entry)))
    setConnectionExpanded(false)
    setCreateDatabaseChoice(null)
    setOverwriteAcknowledged(false)
  }, [entry.id, sourceType, originalTarget])

  useEffect(() => {
    if (entry.restoreDefaults) return
    setTargetHost(defaultHostValue)
  }, [defaultHostValue, entry.restoreDefaults])

  const localPathTarget =
    (isPath || isGit) && sourceKind !== "s3" && targetHost === LOCAL_HOST_VALUE
      ? targetName.trim()
      : ""
  useEffect(() => {
    if (!open || !localPathTarget) {
      setContainerTargetCheckPath("")
      return
    }
    const timer = setTimeout(() => setContainerTargetCheckPath(localPathTarget), 250)
    return () => clearTimeout(timer)
  }, [open, localPathTarget])
  const containerTargetQuery = useQuery({
    queryKey: ["backups", "storage-root", "restore-target", containerTargetCheckPath],
    enabled: open && Boolean(containerTargetCheckPath),
    staleTime: 30_000,
    retry: false,
    queryFn: async () => {
      const response = await fetch(
        `/api/backups/storage-root?path=${encodeURIComponent(containerTargetCheckPath)}`
      )
      if (!response.ok) throw new Error("Failed to check restore target")
      return response.json() as Promise<{
        inContainer?: boolean
        pathOnMountedVolume?: boolean | null
      }>
    },
  })
  const containerTargetWarning =
    open &&
    !restoredTarget &&
    containerTargetCheckPath &&
    containerTargetCheckPath === targetName.trim()
      ? restoreTargetContainerWarning({
          inContainer: Boolean(containerTargetQuery.data?.inContainer),
          targetPath: containerTargetCheckPath,
          targetOnMountedVolume: containerTargetQuery.data?.pathOnMountedVolume,
        })
      : null

  // Contract C5: the run snapshot's host wins over the live config.
  useEffect(() => {
    const defaults = entry.restoreDefaults
    if (!defaults || defaultsAppliedFor.current === entry.id) return
    defaultsAppliedFor.current = entry.id
    if (showHostPicker) {
      setTargetHost(defaults.targetServerId || LOCAL_HOST_VALUE)
    }
    if (defaults.databaseConnection) {
      setDbForm(initialDatabaseConnectionForm(defaults.databaseConnection))
    }
  }, [entry.id, entry.restoreDefaults, showHostPicker])

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])

  const endWaitingForBro = useCallback(() => {
    waitingForBroRef.current = false
    recallStartedAtRef.current = null
    setWaitingForBro(false)
  }, [])

  useEffect(() => {
    return () => stopPolling()
  }, [stopPolling])

  // Tick elapsed time; stop polling at the max instead of spinning forever.
  useEffect(() => {
    if (!waitingForBro || recallStartedAt == null) return
    const tick = () => {
      const elapsed = Date.now() - recallStartedAt
      setElapsedMs(elapsed)
      if (shouldStopRecallPolling(elapsed)) {
        stopPolling()
        endWaitingForBro()
        setTimedOut(true)
      }
    }
    tick()
    const handle = setInterval(tick, 1000)
    return () => clearInterval(handle)
  }, [waitingForBro, recallStartedAt, stopPolling, endWaitingForBro])

  const label = isDatabase
    ? "Restore DB"
    : isPath
      ? "Restore path"
      : isGit
        ? "Restore Git"
        : "Restore volume"
  const servers = serversQuery.data || []
  const selectedServerId = targetHost === LOCAL_HOST_VALUE ? null : targetHost || null
  const selectedServer = selectedServerId
    ? servers.find((server) => server.id === selectedServerId) || null
    : null
  const targetHostLabel = selectedServer
    ? selectedServer.name
    : selectedServerId
      ? selectedServerId === originalServerId
        ? entry.backupConfig?.server?.name || "Selected server"
        : "Selected server"
      : "This host"
  const originalHostId =
    sourceKind === "local" || sourceKind === "git" ? null : originalServerId || null
  const hostChanged = selectedServerId !== originalHostId
  const actionLabel = preflight?.primaryLabel || "Restore"

  const finishRestore = (data: RestoreMutationData) => {
    stopPolling()
    endWaitingForBro()
    setTimedOut(false)
    setRestoreError(null)
    const target = data.targetPath || data.database || data.volumeName || targetName.trim()
    setRestoredTarget(target || "the target")
    const restored = data.database
      ? `database "${data.database}"`
      : data.targetPath
        ? `${isGit ? "Git mirror" : "path"} "${data.targetPath}"`
        : data.volumeName
          ? `volume "${data.volumeName}"`
          : "backup"
    onRestored?.({
      status: "success",
      message: `Restored ${restored} onto ${targetHostLabel}`,
      log: data.log,
    })
  }

  const failRestore = (message: string) => {
    stopPolling()
    endWaitingForBro()
    setRestoreError(message)
    onRestored?.({ status: "failed", message })
  }

  const beginWaitingForBro = () => {
    const clock = recallWaitClock({
      waiting: waitingForBroRef.current,
      startedAt: recallStartedAtRef.current,
      now: Date.now(),
    })
    if (!clock.reset) return
    waitingForBroRef.current = true
    recallStartedAtRef.current = clock.startedAt
    setRecallStartedAt(clock.startedAt)
    setElapsedMs(0)
    setWaitingForBro(true)
    if (!pollRef.current) {
      pollRef.current = setInterval(() => {
        if (inFlightRef.current) return
        const currentPayload = payloadRef.current
        if (!currentPayload) return
        inFlightRef.current = true
        // Synchronous retry: 202 waiting keeps polling, 200/error finishes.
        restoreMutation.mutate(restoreRecallPollPayload(currentPayload), {
          onSuccess: (again) => {
            if (again.status === "waiting") return
            if (again.status === "running") {
              stopPolling()
              endWaitingForBro()
              if (again.restoreId) {
                setActiveRestoreId(again.restoreId)
              } else {
                failRestore("Restore started without a restore id")
              }
              return
            }
            finishRestore(again)
          },
          onError: (error) => {
            failRestore(
              error instanceof Error ? error.message : "Failed to restore backup"
            )
          },
          onSettled: () => {
            inFlightRef.current = false
          },
        })
      }, 3000)
    }
  }

  const handleCancelRestore = () => {
    if (!activeRestoreId) return
    cancelRestoreMutation.mutate(activeRestoreId)
  }

  const configuredTarget = isDatabase
    ? originalTarget || entry.backupConfig?.sourcePath || ""
    : entry.backupConfig?.sourcePath || ""
  const requestedTarget = targetName.trim()
  const nameChanged = Boolean(
    requestedTarget && configuredTarget && requestedTarget !== configuredTarget
  )
  const dbFormIssue = showDbConnection ? databaseConnectionFormIssue(dbForm) : null
  const dbTarget =
    showDbConnection && !dbFormIssue
      ? databaseTargetFromForm({ form: dbForm, defaults: dbDefaults })
      : undefined
  const dbConnectionRetarget =
    showDbConnection &&
    Boolean(dbTarget) &&
    databaseTargetIsRetarget(dbTarget, {
      dbClient: dbDefaults.client,
      dbContainer: dbDefaults.container,
      dbHost: dbDefaults.host,
      dbUser: dbDefaults.user,
    })
  const suggestedTarget = initialRestoreTarget({
    sourceType,
    mode: "new-location",
    originalTarget,
    now: stamp,
  })
  const createDatabaseEffective = showDbConnection
    ? (createDatabaseChoice ??
      defaultCreateDatabase({
        targetName: requestedTarget,
        originalTarget,
        hostChanged,
      }))
    : false
  const retargetForRequest =
    hostChanged || nameChanged || dbConnectionRetarget
  const retargetRequired = restoreNeedsRetargetConfirm({
    sourceType,
    hostChanged,
    connectionChanged: dbConnectionRetarget,
    nameChanged,
    mode: targetMode,
    targetName: requestedTarget,
    suggestedTarget,
  })
  const needsRetargetAck = retargetRequired && !retargetAcknowledged
  // Explicit choice: new location/new database vs overwriting the original.
  // Volume and Git restores always require the overwrite confirmation.
  const supportsTargetModes = restoreSupportsTargetModes(sourceType)
  const needsOverwriteAck = restoreNeedsOverwriteConfirm({
    sourceType,
    mode: targetMode,
    targetName: requestedTarget,
    originalTarget,
  })
  const overwriteAckMissing = needsOverwriteAck && !overwriteAcknowledged
  // The stored file is good but newer than this record: restoring it needs an
  // explicit yes. Selected files come from an index of the recorded file.
  const artifactChanged = isChangedArtifactMessage(restoreError)
  const changedAckMissing = artifactChanged && !changedAccepted
  const overwriteConfirmLabel = restoreOverwriteConfirmLabel({
    sourceType,
    targetName: requestedTarget,
  })

  const summaryParts = [
    entry.backupConfig?.name || "Backup",
    entry.startTime ? format(new Date(entry.startTime), "PPp") : null,
    entry.totalSize != null ? formatBytes(entry.totalSize) : null,
  ].filter((part): part is string => Boolean(part))

  const sourceLabel = entry.backupConfig
    ? sourceEndpointName(entry.backupConfig)
    : "—"
  const sourcePathText = entry.backupConfig
    ? sourcePathLabel(entry.backupConfig)
    : ""
  const targetNameLabel = isDatabase
    ? `database ${requestedTarget || "…"}`
    : isPath || isGit
      ? requestedTarget || "…"
      : `volume ${requestedTarget || "…"}`

  const retargetReason =
    hostChanged && (nameChanged || dbConnectionRetarget)
      ? "a different host and target"
      : hostChanged
        ? "a different host"
        : dbConnectionRetarget && !nameChanged
          ? "a different database connection"
          : "a different target"

  const resetForm = () => {
    stopPolling()
    payloadRef.current = null
    const now = new Date()
    const mode = defaultRestoreTargetMode(sourceType)
    setStamp(now)
    setTargetMode(mode)
    setTargetName(
      initialRestoreTarget({
        sourceType,
        mode,
        originalTarget,
        now,
      })
    )
    setTargetHost(defaultHostValue)
    setDbForm(initialDatabaseConnectionForm(databaseDefaultsFromEntry(entry)))
    setConnectionExpanded(false)
    setCreateDatabaseChoice(null)
    setRetargetAcknowledged(false)
    setOverwriteAcknowledged(false)
    setChangedAccepted(false)
    setRestoreError(null)
    setRestoredTarget(null)
    endWaitingForBro()
    setTimedOut(false)
    inFlightRef.current = false
  }

  const handleModeChange = (mode: RestoreTargetMode) => {
    if (mode === targetMode) return
    const now = new Date()
    setStamp(now)
    setTargetMode(mode)
    setTargetName(
      initialRestoreTarget({
        sourceType,
        mode,
        originalTarget,
        now,
      })
    )
    setOverwriteAcknowledged(false)
  }

  const handleRestore = () => {
    if (
      !requestedTarget ||
      restoreMutation.isPending ||
      waitingForBro ||
      activeRestoreId ||
      needsRetargetAck ||
      overwriteAckMissing ||
      changedAckMissing ||
      Boolean(dbFormIssue)
    ) {
      return
    }
    setRestoreError(null)
    setRestoredTarget(null)
    setTimedOut(false)
    setActiveRestoreId(null)
    const payload: RestoreRequestPayload = {
      id: entry.id,
      allowRetarget: retargetForRequest,
      targetServerId: selectedServerId || undefined,
      ...(selectedPaths ? { includePaths: selectedPaths } : {}),
      ...(changedAccepted ? { acceptChangedArtifact: true } : {}),
      ...(isDatabase
        ? {
            databaseName: requestedTarget || undefined,
            ...(showDbConnection && dbTarget
              ? { databaseTarget: dbTarget }
              : {}),
            ...(showDbConnection
              ? { createDatabase: createDatabaseEffective }
              : {}),
          }
        : isPath || isGit
          ? { targetPath: requestedTarget || undefined }
          : { volumeName: requestedTarget || undefined }),
    }

    // After a failed attempt (e.g. the friend sent back a corrupt copy), the
    // server refuses until the client explicitly asks again.
    const retryFailedRecall = Boolean(restoreError)
    const requestPayload: RestoreRequestPayload = {
      ...payload,
      ...(retryFailedRecall ? { retry: true } : {}),
    }
    payloadRef.current = payload

    restoreMutation.mutate(requestPayload, {
      onSuccess: (data) => {
        if (data.status === "waiting") {
          beginWaitingForBro()
          return
        }
        if (data.status === "running") {
          stopPolling()
          endWaitingForBro()
          if (data.restoreId) {
            setActiveRestoreId(data.restoreId)
          } else {
            failRestore("Restore started without a restore id")
          }
          return
        }
        finishRestore(data)
      },
      onError: (error) => {
        failRestore(
          error instanceof Error ? error.message : "Failed to restore backup"
        )
      },
    })
  }

  // Follow the async restore job (SSE updates the detail query on finished;
  // GET /api/restores/:id polls every 3 s as a fallback while running).
  useEffect(() => {
    if (!activeRestoreId || !activeRestoreQuery.data) return
    const run = activeRestoreQuery.data
    if (run.id !== activeRestoreId || run.status === "running") return
    setActiveRestoreId(null)
    if (run.status === "success") {
      finishRestore({
        restoreId: run.id,
        log: run.logOutput ?? undefined,
        targetPath: run.target?.path ?? undefined,
        database: run.target?.database ?? undefined,
        volumeName: run.target?.volume ?? undefined,
      })
    } else if (run.status === "failed") {
      failRestore(run.errorMessage || "Failed to restore backup")
    } else if (run.status === "waiting") {
      beginWaitingForBro()
    }
  }, [activeRestoreId, activeRestoreQuery.data])

  // Reset the dialog form whenever it opens and clean up polling on close,
  // including when the parent controls the open state.
  useEffect(() => {
    if (open) {
      resetForm()
    } else {
      stopPolling()
      endWaitingForBro()
      setTimedOut(false)
      setRestoreError(null)
      setRestoredTarget(null)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!eligible) {
    return null
  }

  const activeRestoreLiveLog =
    activeLiveLog.data?.log ||
    (activeRestoreQuery.data?.liveLog
      ? activeRestoreQuery.data.logOutput ?? ""
      : "")
  const activeRestorePhase =
    activeLiveLog.data?.phase ||
    activeRestoreQuery.data?.livePhase ||
    "restoring"

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => setOpen(next)}
    >
      {hideTrigger ? null : (
        <AlertDialogTrigger asChild>
          {children || (
            <Button
              type="button"
              variant={variant}
              size={size}
              className={className}
              aria-label={size === "icon" ? label : undefined}
              title={size === "icon" ? label : undefined}
            >
              <RotateCcwIcon className={size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4"} />
              {size === "icon" ? null : label}
            </Button>
          )}
        </AlertDialogTrigger>
      )}
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {selectedPaths
              ? "Restore selected files?"
              : isDatabase
                ? "Restore database dump?"
                : isPath
                  ? "Restore path tree?"
                  : isGit
                    ? "Restore Git mirror?"
                    : "Restore Docker volume?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isPeerRun
              ? `This backup is stored on ${friendName}'s computer. We'll ask their app for it, then restore it here. Existing files at the target may be overwritten.`
              : isDatabase
                ? "Loads the .sql.gz dump into the target database. Choose a new database to keep the original untouched, or use the original. For a rebuilt server, set the connection on the target. Existing objects may be overwritten or conflict depending on the dump contents. Database roles and grants are not in the dump."
                : isPath
                  ? selectedPaths
                    ? "This restores only the selected files/folders, keeping their relative paths under the target path. Files at the target that are not selected are not deleted."
                    : "This copies the backed-up files back onto the target path (this host, an SSH host, or an S3 prefix). Choose a new location to keep the original untouched, or restore in place to overwrite it. Files at the target that are not in the backup are not deleted."
                  : isGit
                    ? "This unpacks the bare Git mirror archive into the target directory (this host or an SSH dest). Existing files at that path may be overwritten."
                    : "This uploads the backup archive to the target host and extracts it into the selected paths of the target volume. Existing files in that volume will be overwritten, so stop the containers that use it first. Images, networks, and compose config are not restored."}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {preflight ? (
          <RestorePreflightAlert
            preflight={preflight}
            restoredTarget={restoredTarget}
          />
        ) : null}

        {deliveryState === "failed" && deliveryError ? (
          <Alert variant="destructive">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Delivery failed</AlertTitle>
            <AlertDescription>{deliveryError}</AlertDescription>
          </Alert>
        ) : null}

        {entry.restoreDefaults?.configChangedSinceRun ? (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>This backup was changed after this run</AlertTitle>
            <AlertDescription>
              Targets below come from the run itself. Double-check the path or
              database before restoring.
            </AlertDescription>
          </Alert>
        ) : null}

        {restoredTarget ? (
          <Alert variant="success">
            <CheckCircle2Icon className="h-4 w-4" />
            <AlertTitle>Restore complete</AlertTitle>
            <AlertDescription>
              Restored to <span className="font-mono break-all">{restoredTarget}</span>
            </AlertDescription>
          </Alert>
        ) : null}

        {restoreError ? (
          <Alert variant="destructive">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>
              {artifactChanged ? "The stored file is not the one from this run" : "Restore failed"}
            </AlertTitle>
            <AlertDescription>
              {restoreError}
              {artifactChanged && selectedPaths ? (
                <span className="mt-2 block font-medium">
                  Selected files cannot be restored from it. Restore the whole backup to a new
                  location and take the files from there.
                </span>
              ) : null}
              {artifactChanged && !selectedPaths ? (
                <label className="mt-2 flex items-start gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={changedAccepted}
                    onChange={(event) => setChangedAccepted(event.target.checked)}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                  />
                  Restore this newer file anyway. I know its date and settings are unknown.
                </label>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {activeRestoreId ? (
          <div className="space-y-3 rounded-md border bg-muted/20 p-3">
            <Progress value={55} className="animate-pulse" />
            <LiveLogPanel
              log={activeRestoreLiveLog}
              phase={activeRestorePhase}
              maxHeightClassName="max-h-64"
            />
            <p className="text-xs text-muted-foreground">
              The restore runs on the server. You can close this dialog and
              follow it from History; cancelling may leave the target partially
              modified.
            </p>
          </div>
        ) : null}

        {waitingForBro ? (
          <div className="space-y-3 rounded-md border bg-muted/20 p-3">
            <Progress value={35} className="animate-pulse" />
            <div className="space-y-1">
              <p className="text-sm font-medium">{waitingCopy.headline}</p>
              <p className="text-xs text-muted-foreground">{waitingCopy.detail}</p>
              <p className="text-xs text-muted-foreground">
                Elapsed {formatElapsed(elapsedMs)}
              </p>
              {waitingCopy.closeHint ? (
                <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
                  {waitingCopy.closeHint}
                </p>
              ) : null}
            </div>
            <ol className="space-y-1.5 text-sm">
              {stages.map((stage, index) => (
                <li key={stage.id} className="flex items-start gap-2">
                  <span
                    className={
                      index === 0
                        ? "mt-1 h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500"
                        : "mt-1 h-2 w-2 shrink-0 rounded-full bg-muted-foreground/30"
                    }
                    aria-hidden
                  />
                  <span
                    className={
                      index === 0 ? "font-medium" : "text-muted-foreground"
                    }
                  >
                    {stage.label}
                  </span>
                </li>
              ))}
            </ol>
            {elapsedMs >= RECALL_CLOSE_HINT_AFTER_MS ? null : (
              <p className="text-xs text-muted-foreground">
                Keep this window open for progress — the request is saved even if
                you close it.
              </p>
            )}
          </div>
        ) : null}

        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            handleRestore()
          }}
        >
          <div
            className="space-y-1 rounded-md border bg-muted/40 p-3 text-sm"
            role="group"
            aria-label="Restore summary"
          >
            <p className="font-medium">{summaryParts.join(" · ")}</p>
            {selectedPaths ? (
              <div className="space-y-1 rounded border border-primary/20 bg-background/60 p-2">
                <p className="font-medium">
                  Selected files ({selectedPaths.length})
                </p>
                <ul className="max-h-28 space-y-0.5 overflow-auto break-all font-mono text-xs text-muted-foreground">
                  {selectedPaths.slice(0, 12).map((item) => (
                    <li key={item}>{item || "/"}</li>
                  ))}
                </ul>
                {selectedPaths.length > 12 ? (
                  <p className="text-xs text-muted-foreground">
                    …and {selectedPaths.length - 12} more
                  </p>
                ) : null}
              </div>
            ) : null}
            <p className="break-words text-muted-foreground">
              <span className="font-medium text-foreground">From</span>{" "}
              {sourceLabel}
              {sourcePathText ? ` · ${sourcePathText}` : ""}
            </p>
            <p className="break-words text-muted-foreground">
              <span className="font-medium text-foreground">To</span>{" "}
              {targetHostLabel} · {targetNameLabel}
            </p>
            <p className="pt-1 text-xs text-muted-foreground">
              {isDatabase
                ? "Existing objects may be overwritten or conflict depending on the dump contents."
                : "This is a merge: files at the target that are not in the backup are not deleted."}
            </p>
          </div>

          {waitingForBro ? (
            <p className="text-sm text-amber-700 dark:text-amber-400" aria-live="polite">
              {PEER_RECALL_WAITING_MESSAGE}
            </p>
          ) : null}

          <div className="space-y-3">
            {supportsTargetModes ? (
              <div
                className="space-y-2"
                role="radiogroup"
                aria-label="Restore destination choice"
              >
                {(["new-location", "in-place"] as const).map((mode) => (
                  <label
                    key={mode}
                    className={cn(
                      "flex items-start gap-2 rounded-md border p-3 text-sm",
                      targetMode === mode
                        ? mode === "in-place"
                          ? "border-amber-500/50 bg-amber-500/10"
                          : "border-primary/40 bg-primary/5"
                        : "border-border"
                    )}
                  >
                    <input
                      type="radio"
                      name={`restore-mode-${entry.id}`}
                      value={mode}
                      checked={targetMode === mode}
                      onChange={() => handleModeChange(mode)}
                      disabled={
                        waitingForBro ||
                        Boolean(restoredTarget) ||
                        Boolean(activeRestoreId)
                      }
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 space-y-0.5">
                      <span className="block font-medium">
                        {restoreModeLabel(mode, sourceType)}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {restoreModeDescription(mode, sourceType)}
                      </span>
                      {mode === "in-place" && originalTarget ? (
                        <span className="block break-all font-mono text-xs text-amber-800 dark:text-amber-300">
                          {originalTarget}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </div>
            ) : null}

            {showHostPicker ? (
              <div className="space-y-2">
                <Label htmlFor={`restore-host-${entry.id}`}>Restore onto</Label>
                <Select
                  value={targetHost}
                  onValueChange={setTargetHost}
                  disabled={
                    waitingForBro ||
                    Boolean(restoredTarget) ||
                    Boolean(activeRestoreId)
                  }
                >
                  <SelectTrigger id={`restore-host-${entry.id}`} className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[130]">
                    {sourceKind === "local" || sourceKind === "git" ? (
                      <SelectItem value={LOCAL_HOST_VALUE}>This host</SelectItem>
                    ) : originalServerId ? (
                      <SelectItem value={originalServerId}>
                        {entry.backupConfig?.server?.name || "Original server"}
                      </SelectItem>
                    ) : (
                      <SelectItem value={LOCAL_HOST_VALUE}>This host</SelectItem>
                    )}
                    {servers
                      .filter((server) => server.id !== originalServerId)
                      .map((server) => (
                        <SelectItem
                          key={server.id}
                          value={server.id}
                          disabled={server.authType !== "key"}
                        >
                          {server.name} ({server.host})
                          {server.authType !== "key" ? " — needs SSH key" : ""}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="space-y-2">
              <Label htmlFor={`restore-target-${entry.id}`}>
                {isDatabase
                  ? "Target database name"
                  : isPath
                    ? "Target path"
                    : isGit
                      ? "Target directory"
                      : "Target volume name"}
              </Label>
              <Input
                id={`restore-target-${entry.id}`}
                value={targetName}
                onChange={(e) => setTargetName(e.target.value)}
                disabled={
                  waitingForBro ||
                  Boolean(restoredTarget) ||
                  Boolean(activeRestoreId)
                }
                required
                aria-describedby={`restore-target-help-${entry.id}`}
                placeholder={
                  isGit
                    ? "/backups/git/restore"
                    : entry.backupConfig?.sourcePath ||
                      (isDatabase ? "database" : isPath ? "/path/to/restore" : "volume-name")
                }
              />
              <p
                id={`restore-target-help-${entry.id}`}
                className="text-xs text-muted-foreground"
              >
                {isDatabase
                  ? targetMode === "in-place"
                    ? "The dump is loaded into the original database name on the selected host."
                    : "The dump is loaded into this database; the original stays untouched."
                  : isGit
                    ? "The bare mirror archive is unpacked into this directory."
                    : targetMode === "in-place"
                      ? "Overwrites the original source. Files at the target that are not in the backup are not deleted."
                      : "Writes a fresh copy next to the original; the original stays untouched. Files at the target that are not in the backup are not deleted."}
              </p>
              {containerTargetWarning ? (
                <Alert variant="warning">
                  <AlertTriangleIcon className="h-4 w-4" />
                  <AlertTitle>Restore target is inside the container</AlertTitle>
                  <AlertDescription>{containerTargetWarning}</AlertDescription>
                </Alert>
              ) : null}
            </div>

            {showDbConnection ? (
              <DatabaseRestoreFields
                entryId={entry.id}
                engine={dbEngine}
                targetHost={targetHost}
                databaseName={requestedTarget}
                hasSavedPassword={
                  entry.restoreDefaults?.databaseConnection
                    ? entry.restoreDefaults.databaseConnection.hasSavedPassword !==
                      false
                    : entry.backupConfig?.hasDbPassword !== false
                }
                backupId={entry.backupConfig?.id}
                form={dbForm}
                onFormChange={setDbForm}
                expanded={connectionExpanded}
                onExpandedChange={setConnectionExpanded}
                disabled={
                  waitingForBro ||
                  Boolean(restoredTarget) ||
                  Boolean(activeRestoreId)
                }
                showCreateDatabase
                createDatabase={createDatabaseEffective}
                onCreateDatabaseChange={setCreateDatabaseChoice}
              />
            ) : null}
          </div>

          {retargetRequired ? (
            <label className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200">
              <input
                type="checkbox"
                checked={retargetAcknowledged}
                onChange={(e) => setRetargetAcknowledged(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 rounded border-input accent-primary"
              />
              <span>
                I understand this restores to {retargetReason} than the backup’s
                source location.
              </span>
            </label>
          ) : null}

          {needsOverwriteAck ? (
            <label className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm text-foreground">
              <input
                type="checkbox"
                checked={overwriteAcknowledged}
                onChange={(e) => setOverwriteAcknowledged(e.target.checked)}
                className="mt-0.5 size-4 shrink-0 rounded border-input accent-primary"
              />
              <span className="break-words">{overwriteConfirmLabel}</span>
            </label>
          ) : null}

          <AlertDialogFooter className="sticky -bottom-4 z-10 -mx-4 -mb-4 border-t bg-background px-4 py-3 sm:-bottom-6 sm:-mx-6 sm:-mb-6 sm:px-6">
            <AlertDialogCancel type="button">
              {waitingForBro || timedOut
                ? "Close"
                : restoredTarget
                  ? "Done"
                  : activeRestoreId
                    ? "Close"
                    : "Cancel"}
            </AlertDialogCancel>
            {restoredTarget ? null : activeRestoreId ? (
              <LoadingButton
                type="button"
                variant="destructive"
                onClick={handleCancelRestore}
                isLoading={cancelRestoreMutation.isPending}
                loadingText="Cancelling…"
              >
                Cancel restore
              </LoadingButton>
            ) : timedOut ? (
              <LoadingButton
                type="button"
                onClick={handleRestore}
                isLoading={restoreMutation.isPending}
                loadingText="Requesting…"
              >
                Request again
              </LoadingButton>
            ) : (
              <LoadingButton
                type="submit"
                isLoading={restoreMutation.isPending || waitingForBro}
                loadingText={waitingForBro ? "Waiting for your friend…" : "Restoring…"}
                disabled={
                  !requestedTarget ||
                  restoreMutation.isPending ||
                  waitingForBro ||
                  needsRetargetAck ||
                  overwriteAckMissing ||
                  changedAckMissing ||
                  Boolean(dbFormIssue)
                }
              >
                {actionLabel}
              </LoadingButton>
            )}
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * Pre-restore warning (friend offline / delivery waiting). Hidden once a
 * restore has completed so the success state cannot sit next to a stale
 * "LazyBro is offline" warning.
 */
export function RestorePreflightAlert({
  preflight,
  restoredTarget,
}: {
  preflight: ReturnType<typeof restorePreflightCopy>
  restoredTarget: string | null
}) {
  if (!preflight || restoredTarget) return null
  return (
    <Alert variant={preflight.tone === "warning" ? "warning" : "info"}>
      <AlertTriangleIcon className="h-4 w-4" />
      <AlertTitle>{preflight.title}</AlertTitle>
      <AlertDescription>{preflight.detail}</AlertDescription>
    </Alert>
  )
}
