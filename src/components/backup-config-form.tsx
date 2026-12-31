"use client"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { inputClassName } from "@/components/ui/input"
import { LoadingButton } from "@/components/ui/loading-button"
import { NativeSelect } from "@/components/ui/select"
import { textareaClassName } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import {
  findExactConflictInList,
  findNestedOverlapsInList,
  getSuggestStorageRoot,
  isLocalPathInsideStorageRoots,
  slugifyName,
  suggestDestinationPath,
  type EndpointKind,
} from "@/lib/backup/destination"
import { ApiError } from "@/lib/api/client-error"
import {
  CONTAINER_LOCAL_DESTINATION_WARNING,
  CONTAINER_LOCAL_SOURCE_HINT,
} from "@/lib/backup/container-env-text"
import { formatBandwidthLimitInput } from "@/lib/backup/bandwidth"
import { preserveMetadataCombinationIssue } from "@/lib/backup/preserve-metadata"
import { useBackups, type Backup } from "@/lib/hooks/useBackups"
import { useGitRepos } from "@/lib/hooks/useGitRepos"
import {
  fetchContainerDbHints,
  Server,
  useLocalDockerContainers,
  useLocalDockerVolumes,
  useLocalVolumeContainers,
  useServerDockerContainers,
  useServerDockerVolumes,
  useServerVolumeContainers,
} from "@/lib/hooks/useServers"
import { StopContainersSection } from "@/components/stop-containers-section"
import { useS3Profiles, type S3Profile } from "@/lib/hooks/useS3Profiles"
import { useEncryption } from "@/lib/hooks/useEncryption"
import { PeerPresence } from "@/components/peer/peer-presence"
import { RetentionPreviewButton } from "@/components/retention-preview-dialog"
import { friendPossessive } from "@/lib/peer/friend-copy"
import {
  CREATE_ENCRYPTION_KEY_FIRST,
  FRIEND_ENCRYPTION_NOTE,
  missingEncryptionKeyMessage,
} from "@/lib/crypto/encryption-key-message"
import {
  AlertTriangleIcon,
  ArrowLeftRightIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  CopyIcon,
  GitBranchIcon,
  HardDriveIcon,
  Loader2Icon,
  RefreshCwIcon,
  ServerIcon,
  UsersIcon,
} from "lucide-react"
import Link from "next/link"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { usePeers, type PeerSummary } from "@/lib/hooks/usePeers"
import { cronPresets } from "@/lib/cron/presets"
import {
  DEFAULT_TIMEZONE,
  formatCronExpression,
  formatInTimezone,
  isValidTimezone,
} from "@/lib/cron/format"
import { getNextCronDate } from "@/lib/cron/next"
import { useSettings } from "@/lib/hooks/useSettings"
import { jobTransfersThroughServer } from "@/lib/backup/transfer-keys"
import {
  RETENTION_WINDOW_PRESETS,
  GFS_RETENTION_PRESET,
  versionsForRetentionWindow,
} from "@/lib/backup/retention-presets"
import {
  DEFAULT_GFS_RETENTION,
  describeGfsRetention,
  estimateGfsKeep,
  type GfsRetentionPolicy,
} from "@/lib/backup/gfs-retention"
import type { BackupFormData, SourceKind } from "@/lib/backup/form-payload"
import { LINKED_COPY_SCHEDULE } from "@/lib/backup/linked-copy"
import { defaultEnableDedup } from "@/lib/backup/dedup-default"
import {
  databaseListNote,
  deriveBulkTargets,
  findDatabaseCoverName,
  findVolumeCoverName,
  type BulkBackupItem,
} from "@/lib/backup/bulk"
import {
  BulkItemChecklist,
  BulkTargetPreview,
} from "@/components/bulk-backup-picker"
import {
  VERSIONING_OFF_WARNING,
  defaultEnableVersioning,
  versioningCostHint,
} from "@/lib/backup/versioning-default"
import {
  INSTANCE_LOCAL_DESTINATION_WARNING,
  isLocalInstanceBackupDestination,
} from "@/lib/backup/instance-destination"
import { applyContainerDbHintsToForm, type DbHintField } from "@/lib/docker/db-hints-apply"
import { useQuery } from "@tanstack/react-query"

export type { SourceKind }

const inputClass = inputClassName
const labelClass = "block text-sm font-medium"
const checkClass = "mt-0.5 size-4 shrink-0 accent-primary"
const DB_HINT_FIELDS: readonly DbHintField[] = [
  "dbEngine",
  "dbUser",
  "dbPassword",
  "sourcePath",
  "dbHost",
  "dbPort",
]

type NumberField =
  | "versionsToKeep"
  | "retentionMaxAge"
  | "retentionMinKeep"
  | "gfsKeepDaily"
  | "gfsKeepWeekly"
  | "gfsKeepMonthly"

type ListQueryState = {
  isLoading: boolean
  isError: boolean
  refetch: () => unknown
}

type DockerListQuery = ListQueryState & {
  data?: string[]
  isFetching: boolean
  error: unknown
}

type VolumeBulkControl = {
  active: boolean
  onActiveChange: (active: boolean) => void
  selected: string[]
  onSelectedChange: (next: string[]) => void
  coveredBy: (item: string) => string | null
  preview?: ReactNode
}

type EndpointPanelProps = {
  title: string
  kind: SourceKind
  onKindChange: (kind: SourceKind) => void
  isSource: boolean
  allowPeer: boolean
  serverId: string
  onServerChange: (id: string) => void
  servers: Server[]
  s3ProfileId: string
  onS3ProfileChange: (id: string) => void
  s3Profiles: S3Profile[]
  s3ProfilesQuery: ListQueryState
  gitRepoId: string
  onGitRepoChange: (id: string) => void
  gitRepos: Array<{ id: string; name: string }>
  gitReposQuery: ListQueryState
  peerId: string
  onPeerChange: (id: string) => void
  activePeers: Array<{ id: string; name: string; quotaGb: number }>
  selectedPeer?: PeerSummary | null
  peerFolderName?: string
  friendLabel?: string
  configName?: string
  onPathTouched?: () => void
  peersQuery: ListQueryState
  sourceType: BackupFormData["sourceType"]
  onSourceTypeChange: (type: BackupFormData["sourceType"]) => void
  path: string
  onPathChange: (path: string) => void
  pathExtra?: ReactNode
  volumesQuery: DockerListQuery
  volumeBulk?: VolumeBulkControl
  fieldErrors: Record<string, string>
  idPrefix: "from" | "to"
  inContainer?: boolean
  containerDestinationWarning?: boolean
}

function FieldError({ id, message }: { id?: string; message?: string }) {
  if (!message) return null
  return (
    <p id={id} className="text-xs text-destructive" role="alert">
      {message}
    </p>
  )
}

function endpointPathPlaceholder(kind: SourceKind, isSource: boolean): string {
  if (kind === "s3" || kind === "peer") return "backups/my-app"
  if (isSource) return "/var/www"
  return "/backups/my-app"
}

/** S3/peer object prefixes are relative: strip leading slashes as the user types/transitions. */
function normalizePrefixPath(value: string): string {
  return value.replace(/^\/+/, "")
}

function EndpointListHint({
  query,
  errorText,
  resourceHref,
  resourceLabel,
  suffix,
}: {
  query: ListQueryState
  errorText: string
  resourceHref: string
  resourceLabel: string
  suffix?: string
}) {
  if (query.isError) {
    return (
      <p className="text-xs text-destructive">
        {errorText}{" "}
        <button
          type="button"
          className="underline underline-offset-2"
          onClick={() => void query.refetch()}
        >
          Retry
        </button>
      </p>
    )
  }
  if (query.isLoading) {
    return null
  }
  return (
    <p className="text-xs text-muted-foreground">
      <Link href={resourceHref} className="underline">
        {resourceLabel}
      </Link>{" "}
      first.{suffix ? ` ${suffix}` : ""}
    </p>
  )
}

/** One titled block of the form; the rule above keeps long forms skimmable. */
function FormSection({
  title,
  description,
  action,
  children,
}: {
  title: string
  description?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="space-y-4 border-t pt-6">
      <div>
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-base font-semibold">{title}</h3>
          {action}
        </div>
        {description ? (
          <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
    </div>
  )
}

function KindToggle({
  value,
  onChange,
  idPrefix,
  allowPeer = false,
  allowGit = false,
  label,
}: {
  value: SourceKind
  onChange: (kind: SourceKind) => void
  idPrefix: string
  allowPeer?: boolean
  allowGit?: boolean
  label: string
}) {
  const options: Array<{ kind: SourceKind; label: string; icon: typeof HardDriveIcon }> = [
    { kind: "local", label: "This host", icon: HardDriveIcon },
    { kind: "server", label: "Server", icon: ServerIcon },
    { kind: "s3", label: "S3", icon: CloudIcon },
  ]
  if (allowGit) {
    options.push({ kind: "git", label: "Git", icon: GitBranchIcon })
  }
  if (allowPeer) {
    options.push({ kind: "peer", label: "Bro", icon: UsersIcon })
  }
  return (
    <div
      role="radiogroup"
      aria-label={`${label} endpoint type`}
      className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-2"
    >
      {options.map(({ kind, label: optionLabel, icon: Icon }) => (
        <button
          key={kind}
          type="button"
          id={`${idPrefix}-${kind}`}
          role="radio"
          aria-checked={value === kind}
          onClick={() => onChange(kind)}
          className={`flex h-9 items-center justify-center gap-2 whitespace-nowrap rounded-md border px-2 text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 ${
            value === kind
              ? "border-primary bg-primary/10 font-medium text-foreground"
              : "border-border text-muted-foreground hover:bg-muted/50"
          }`}
        >
          <Icon className="h-4 w-4" />
          {optionLabel}
        </button>
      ))}
    </div>
  )
}

function EndpointPanel({
  title,
  kind,
  onKindChange,
  isSource,
  allowPeer,
  serverId,
  onServerChange,
  servers,
  s3ProfileId,
  onS3ProfileChange,
  s3Profiles,
  s3ProfilesQuery,
  gitRepoId,
  onGitRepoChange,
  gitRepos,
  gitReposQuery,
  peerId,
  onPeerChange,
  activePeers,
  selectedPeer = null,
  peerFolderName = "",
  friendLabel = "your friend",
  configName = "",
  onPathTouched,
  peersQuery,
  sourceType,
  onSourceTypeChange,
  path,
  onPathChange,
  pathExtra,
  volumesQuery,
  volumeBulk,
  fieldErrors,
  idPrefix,
  inContainer = false,
  containerDestinationWarning = false,
}: EndpointPanelProps) {
  const pathField = isSource ? "sourcePath" : "destinationPath"
  const volumesErrorCode = (volumesQuery.error as (Error & { code?: string }) | null)
    ?.code
  const [showPeerAdvanced, setShowPeerAdvanced] = useState(false)
  return (
    <fieldset className="min-w-0 flex-1 space-y-4 rounded-md border p-3 sm:p-4">
      <legend className="sr-only">{title} endpoint</legend>
      <div className="flex items-center gap-2 text-sm font-semibold">
        {kind === "local" ? (
          <HardDriveIcon className="h-4 w-4 text-muted-foreground" />
        ) : kind === "s3" ? (
          <CloudIcon className="h-4 w-4 text-muted-foreground" />
        ) : kind === "peer" ? (
          <UsersIcon className="h-4 w-4 text-muted-foreground" />
        ) : kind === "git" ? (
          <GitBranchIcon className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ServerIcon className="h-4 w-4 text-muted-foreground" />
        )}
        {title}
      </div>

      <KindToggle
        value={kind}
        onChange={onKindChange}
        idPrefix={idPrefix}
        allowPeer={allowPeer}
        allowGit={isSource}
        label={title}
      />

      {kind === "server" && (
        <div className="space-y-1.5">
          <label className={labelClass} htmlFor={`${idPrefix}-server-select`}>
            Server
          </label>
          <NativeSelect
            id={`${idPrefix}-server-select`}
            value={serverId}
            onChange={(e) => onServerChange(e.target.value)}
            required
            aria-invalid={Boolean(fieldErrors[isSource ? "serverId" : "destinationServerId"])}
          >
            <option value="">Select a server</option>
            {servers.map((server) => (
              <option key={server.id} value={server.id}>
                {server.name} ({server.host})
              </option>
            ))}
          </NativeSelect>
          <FieldError
            message={fieldErrors[isSource ? "serverId" : "destinationServerId"]}
          />
        </div>
      )}

      {kind === "s3" && (
        <div className="space-y-1.5">
          <label className={labelClass} htmlFor={`${idPrefix}-s3-select`}>
            S3 profile
          </label>
          <NativeSelect
            id={`${idPrefix}-s3-select`}
            value={s3ProfileId}
            onChange={(e) => onS3ProfileChange(e.target.value)}
            required
            aria-invalid={Boolean(
              fieldErrors[isSource ? "sourceS3ProfileId" : "destinationS3ProfileId"]
            )}
          >
            <option value="">
              {s3ProfilesQuery.isLoading ? "Loading…" : "Select a profile"}
            </option>
            {s3Profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name} ({profile.bucket})
              </option>
            ))}
          </NativeSelect>
          <FieldError
            message={fieldErrors[isSource ? "sourceS3ProfileId" : "destinationS3ProfileId"]}
          />
          {(s3Profiles.length === 0 || s3ProfilesQuery.isError) && (
            <EndpointListHint
              query={s3ProfilesQuery}
              errorText="Could not load S3 profiles."
              resourceHref="/s3-profiles/new"
              resourceLabel="Add an S3 profile"
            />
          )}
        </div>
      )}

      {kind === "git" && (
        <div className="space-y-1.5">
          <label className={labelClass} htmlFor={`${idPrefix}-git-select`}>
            Git repository
          </label>
          <NativeSelect
            id={`${idPrefix}-git-select`}
            value={gitRepoId}
            onChange={(e) => onGitRepoChange(e.target.value)}
            required
            aria-invalid={Boolean(fieldErrors.sourceGitRepoId)}
          >
            <option value="">
              {gitReposQuery.isLoading ? "Loading…" : "Select a repository"}
            </option>
            {gitRepos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.name}
              </option>
            ))}
          </NativeSelect>
          <FieldError message={fieldErrors.sourceGitRepoId} />
          {(gitRepos.length === 0 || gitReposQuery.isError) && (
            <EndpointListHint
              query={gitReposQuery}
              errorText="Could not load Git repositories."
              resourceHref="/git-repos/new"
              resourceLabel="Add a Git repository"
            />
          )}
        </div>
      )}

      {kind === "peer" && (
        <div className="space-y-3">
          <div className="space-y-1">
            <label
              className={labelClass}
              htmlFor={`${idPrefix}-peer-select`}
            >
              Friend
            </label>
            <NativeSelect
              id={`${idPrefix}-peer-select`}
              value={peerId || ""}
              onChange={(e) => onPeerChange(e.target.value)}
              required
              aria-invalid={Boolean(fieldErrors.destinationPeerId)}
            >
              <option value="">
                {peersQuery.isLoading ? "Loading…" : "Select a friend"}
              </option>
              {activePeers.map((peer) => (
                <option key={peer.id} value={peer.id}>
                  {peer.name}
                  {peer.quotaGb ? ` (${peer.quotaGb} GB)` : ""}
                </option>
              ))}
            </NativeSelect>
            <FieldError message={fieldErrors.destinationPeerId} />
            {selectedPeer ? (
              <PeerPresence peer={selectedPeer} className="pt-0.5" />
            ) : null}
            {(activePeers.length === 0 || peersQuery.isError) && (
              <EndpointListHint
                query={peersQuery}
                errorText="Could not load paired friends."
                resourceHref="/settings?tab=bro"
                resourceLabel="Pair a friend in Settings → Bro Space"
                suffix="Encryption is always on for friend destinations."
              />
            )}
          </div>

          {selectedPeer ? (
            <div className="space-y-2 rounded-md border border-dashed p-2.5">
              <p className="text-xs text-muted-foreground">
                Saved in the folder{" "}
                <span className="font-medium text-foreground">{peerFolderName}</span> on{" "}
                {friendPossessive(friendLabel)} computer once their app checks in.
              </p>
              <button
                type="button"
                onClick={() => setShowPeerAdvanced((open) => !open)}
                className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                aria-expanded={showPeerAdvanced}
              >
                {showPeerAdvanced ? (
                  <ChevronDownIcon className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRightIcon className="h-3.5 w-3.5" />
                )}
                Advanced
              </button>
              {showPeerAdvanced ? (
                <div className="space-y-1">
                  <label
                    className={labelClass}
                    htmlFor={`${idPrefix}-peer-folder`}
                  >
                    Folder name on {friendPossessive(friendLabel)} disk
                  </label>
                  <input
                    id={`${idPrefix}-peer-folder`}
                    type="text"
                    className={inputClass}
                    value={path}
                    onChange={(e) => {
                      onPathTouched?.()
                      onPathChange(e.target.value)
                    }}
                    placeholder={slugifyName(configName || "backup")}
                    required
                  />
                  <p className="text-xs text-muted-foreground">
                    A folder inside the space {friendLabel} lent you. Keep the
                    default unless you need separate folders.
                  </p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {isSource && kind !== "git" && (
        <div className="space-y-1.5">
          <label className={labelClass} htmlFor={`${idPrefix}-source-type`}>
            Source type
          </label>
          <NativeSelect
            id={`${idPrefix}-source-type`}
            value={sourceType}
            onChange={(e) =>
              onSourceTypeChange(e.target.value as BackupFormData["sourceType"])
            }
            disabled={kind === "s3"}
            aria-invalid={Boolean(fieldErrors.sourceType)}
          >
            <option value="path">
              {kind === "s3" ? "Object prefix" : "Filesystem path"}
            </option>
            {kind !== "s3" && <option value="docker_volume">Docker volume</option>}
            {kind !== "s3" && <option value="database">Database dump</option>}
            {kind === "local" && (
              <option value="lazybackup_instance">LazyBackup instance data</option>
            )}
          </NativeSelect>
          <FieldError message={fieldErrors.sourceType} />
        </div>
      )}

      {isSource && sourceType === "docker_volume" && kind !== "s3" ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              className={labelClass}
              htmlFor={volumeBulk?.active ? undefined : `${idPrefix}-volume`}
            >
              Docker volume
            </label>
            <div className="flex items-center gap-1">
              {volumeBulk ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={kind === "server" && !serverId}
                  onClick={() => volumeBulk.onActiveChange(!volumeBulk.active)}
                >
                  {volumeBulk.active ? "Single volume" : "Select several"}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2"
                disabled={(kind === "server" && !serverId) || volumesQuery.isFetching}
                onClick={() => volumesQuery.refetch()}
              >
                {volumesQuery.isFetching ? (
                  <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCwIcon className="h-3.5 w-3.5" />
                )}
                <span className="ml-1">Refresh</span>
              </Button>
            </div>
          </div>
          {volumeBulk?.active ? (
            <BulkItemChecklist
              items={volumesQuery.data || []}
              selected={volumeBulk.selected}
              onChange={volumeBulk.onSelectedChange}
              coveredBy={volumeBulk.coveredBy}
              idPrefix={`${idPrefix}-volume-multi`}
              loading={(kind === "server" && !serverId) || volumesQuery.isLoading}
              emptyMessage="No volumes found"
            />
          ) : (
            <NativeSelect
              id={`${idPrefix}-volume`}
              value={path}
              onChange={(e) => onPathChange(e.target.value)}
              required
              disabled={(kind === "server" && !serverId) || volumesQuery.isLoading}
              aria-invalid={Boolean(fieldErrors[pathField])}
            >
              <option value="">
                {kind === "server" && !serverId
                  ? "Select a server first"
                  : volumesQuery.isLoading
                    ? "Loading volumes…"
                    : "Select a volume"}
              </option>
              {path && volumesQuery.data && !volumesQuery.data.includes(path) && (
                <option value={path}>{path} (current)</option>
              )}
              {(volumesQuery.data || []).map((volume) => (
                <option key={volume} value={volume}>
                  {volume}
                </option>
              ))}
            </NativeSelect>
          )}
          <FieldError message={fieldErrors[pathField]} />
          {volumesQuery.isError && (
            <Alert variant="destructive">
              <AlertTriangleIcon className="h-4 w-4" />
              <AlertTitle>
                {volumesErrorCode === "docker_cli_missing"
                  ? "Docker is not available in this instance"
                  : "Could not list volumes"}
              </AlertTitle>
              <AlertDescription>
                {volumesErrorCode === "docker_cli_missing"
                  ? "LazyBackup needs the Docker CLI to list local volumes, and this environment does not have it. Install the Docker CLI, or add this host as a Server over SSH."
                  : volumesQuery.error instanceof Error
                    ? volumesQuery.error.message
                    : "Failed to load Docker volumes"}
              </AlertDescription>
            </Alert>
          )}
          {volumeBulk?.active ? volumeBulk.preview : null}
        </div>
      ) : isSource && sourceType === "lazybackup_instance" ? (
        <p className="text-sm text-muted-foreground">
          Packs this instance&apos;s SQLite database, age encryption vault, and SSH keys.
          Restore is manual (replace DB / import keys). Prefer a passphrase wrap below for
          untrusted destinations.
        </p>
      ) : isSource && kind === "git" ? (
        <p className="text-sm text-muted-foreground">
          Clones a bare mirror on this host, then stores <code>.tar.gz</code> at the
          destination (optional age encryption).
        </p>
      ) : !(isSource && sourceType === "database") &&
        (kind as SourceKind) !== "peer" ? (
        <div className="space-y-1.5">
          <label className={labelClass} htmlFor={`${idPrefix}-path`}>
            {kind === "local"
              ? "Path on this host"
              : kind === "s3"
                ? "Object key prefix"
                : kind === "peer"
                  ? "Object prefix on bro"
                  : "Path on server"}
          </label>
          <input
            id={`${idPrefix}-path`}
            type="text"
            className={inputClass}
            value={path}
            onChange={(e) => onPathChange(e.target.value)}
            placeholder={endpointPathPlaceholder(kind, isSource)}
            required
            spellCheck={false}
            autoCapitalize="off"
            aria-invalid={Boolean(fieldErrors[pathField])}
          />
          <FieldError message={fieldErrors[pathField]} />
          {kind === "local" && isSource && inContainer ? (
            <p className="text-xs text-muted-foreground">
              {CONTAINER_LOCAL_SOURCE_HINT}
            </p>
          ) : null}
          {kind === "local" && !isSource && containerDestinationWarning ? (
            <p className="text-xs text-muted-foreground">
              {CONTAINER_LOCAL_DESTINATION_WARNING}
            </p>
          ) : null}
          {pathExtra}
        </div>
      ) : null}
    </fieldset>
  )
}

function SourceIncludePathsField({
  value,
  onChange,
  error,
}: {
  value: string
  onChange: (value: string) => void
  error?: string
}) {
  const [open, setOpen] = useState(() => Boolean(value.trim()))
  const expanded = open || Boolean(value) || Boolean(error)
  if (!expanded) {
    return (
      <div className="pt-0.5">
        <button
          type="button"
          className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          onClick={() => setOpen(true)}
        >
          Only some folders…
        </button>
      </div>
    )
  }
  return (
    <div className="space-y-1.5 pt-1">
      <label htmlFor="includePaths" className={labelClass}>
        Only these folders
      </label>
      <textarea
        id="includePaths"
        className={textareaClassName}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={2}
        placeholder={"uploads\npublic"}
        spellCheck={false}
        aria-invalid={Boolean(error)}
      />
      <p className="text-xs text-muted-foreground">
        One per line, relative to the source folder. Everything else in it is skipped.
      </p>
      <FieldError message={error} />
    </div>
  )
}

export function backupToFormData(backup: Backup): BackupFormData {
  return {
    name: backup.name,
    sourceKind: backup.sourceKind || "server",
    serverId: backup.serverId || "",
    sourceS3ProfileId: backup.sourceS3ProfileId || "",
    sourceGitRepoId: backup.sourceGitRepoId || "",
    destinationKind: backup.destinationKind || "local",
    destinationServerId: backup.destinationServerId || "",
    destinationS3ProfileId: backup.destinationS3ProfileId || "",
    destinationPeerId: backup.destinationPeerId || "",
    sourceType: backup.sourceType || "path",
    sourcePath: backup.sourcePath,
    destinationPath: backup.destinationPath,
    schedule: backup.schedule,
    excludePatterns: backup.excludePatterns || "",
    includePaths: backup.includePaths || "",
    preBackupCommands: backup.preBackupCommands || "",
    postBackupCommands: backup.postBackupCommands || "",
    onFailureCommands: backup.onFailureCommands || "",
    dbEngine: backup.dbEngine || "postgres",
    dbClient: backup.dbClient || "native",
    dbContainer: backup.dbContainer || "",
    dbHost: backup.dbHost || "127.0.0.1",
    dbPort: backup.dbPort != null ? String(backup.dbPort) : "",
    dbUser: backup.dbUser || "",
    dbPassword: "",
    hasDbPassword: Boolean(backup.hasDbPassword),
    instanceBackupPassphrase: "",
    hasInstanceBackupPassphrase: Boolean(backup.hasInstanceBackupPassphrase),
    enabled: backup.enabled,
    enableEncryption:
      backup.sourceType === "lazybackup_instance"
        ? false
        : Boolean(backup.enableEncryption) || backup.destinationKind === "peer",
    enableDedup:
      backup.sourceType === "lazybackup_instance"
        ? false
        : Boolean(backup.enableDedup),
    deleteExtraneous: Boolean(backup.deleteExtraneous),
    preserveMetadata: Boolean(backup.preserveMetadata),
    allowEmptySource: Boolean(backup.allowEmptySource),
    stopContainers: Array.isArray(backup.stopContainers)
      ? backup.stopContainers
      : [],
    stopVolumeContainers: Boolean(backup.stopVolumeContainers),
    bandwidthLimitMbps: formatBandwidthLimitInput(backup.bandwidthLimitKbps),
    runTimeoutMinutes:
      backup.runTimeoutMinutes != null ? String(backup.runTimeoutMinutes) : "",
    restoreTestIntervalDays:
      backup.restoreTestIntervalDays != null
        ? String(backup.restoreTestIntervalDays)
        : "",
    restoreTestImage: backup.restoreTestImage || "",
    successPingUrl: backup.successPingUrl || "",
    // Peer destinations must keep old runs restorable: versioning is forced on.
    enableVersioning: Boolean(backup.enableVersioning) || backup.destinationKind === "peer",
    versionsToKeep: backup.versionsToKeep ?? 5,
    versionRetentionMode: backup.versionRetentionMode === "gfs" ? "gfs" : "count",
    gfsKeepDaily: backup.gfsKeepDaily ?? DEFAULT_GFS_RETENTION.keepDaily,
    gfsKeepWeekly: backup.gfsKeepWeekly ?? DEFAULT_GFS_RETENTION.keepWeekly,
    gfsKeepMonthly: backup.gfsKeepMonthly ?? DEFAULT_GFS_RETENTION.keepMonthly,
    enableFileRetention:
      backup.destinationKind === "peer" ? false : Boolean(backup.enableFileRetention),
    retentionMaxAge: backup.retentionMaxAge ?? 30,
    retentionMaxAgeUnit: backup.retentionMaxAgeUnit || "days",
    retentionMinKeep: backup.retentionMinKeep ?? 5,
  }
}

/** Prefill create form from an existing config (unique name + destination). */
export function cloneToFormData(backup: Backup): BackupFormData {
  const base = backupToFormData(backup)
  const name = backup.name.toLowerCase().startsWith("copy of ")
    ? backup.name
    : `Copy of ${backup.name}`

  const destinationKind = base.destinationKind
  let destinationPath = base.destinationPath
  if (destinationKind === "local") {
    // Leave empty so auto-suggest builds a unique path from the new name.
    destinationPath = ""
  } else if (destinationPath) {
    destinationPath = `${destinationPath.replace(/\/+$/, "")}-copy`
  }

  return {
    ...base,
    name,
    destinationPath,
    enabled: false,
  }
}

function endpointLabel(
  kind: SourceKind,
  serverId: string,
  servers: Server[],
  s3ProfileId: string,
  s3Profiles: S3Profile[],
  peerId: string,
  peers: Array<{ id: string; name: string }>,
  path: string,
  gitRepoId?: string,
  gitRepos?: Array<{ id: string; name: string }>
): string {
  if (kind === "local") {
    return path ? `this host:${path}` : "this host"
  }
  if (kind === "s3") {
    const profile = s3Profiles.find((p) => p.id === s3ProfileId)
    const name = profile?.name || "s3"
    return path ? `${name}:${path}` : name
  }
  if (kind === "peer") {
    const peer = peers.find((p) => p.id === peerId)
    const name = peer?.name || "bro"
    return path ? `${name}:${path}` : name
  }
  if (kind === "git") {
    const repo = gitRepos?.find((r) => r.id === gitRepoId)
    return repo?.name || "git"
  }
  const server = servers.find((s) => s.id === serverId)
  const name = server?.name || "server"
  return path ? `${name}:${path}` : name
}

type BackupConfigFormProps = {
  mode: "create" | "edit"
  servers: Server[]
  initialData: BackupFormData
  submitting: boolean
  onSubmit: (data: BackupFormData) => Promise<void>
  excludeBackupId?: string
  /** When true (create), auto-suggest local destination until user edits it */
  autoSuggestDestination?: boolean
  /**
   * Linked-copy mode: the config re-lands `copyOf`'s output. Hides the source,
   * schedule, excludes and pre-backup commands; keeps destination/retention.
   */
  copyOf?: { id: string; name: string } | null
  /** Create mode only (not clone or linked copy): allow selecting several volumes/databases. */
  allowBulk?: boolean
  onBulkSubmit?: (
    data: BackupFormData,
    items: BulkBackupItem[]
  ) => Promise<void>
}

export function BackupConfigForm({
  mode,
  servers,
  initialData,
  submitting,
  onSubmit,
  excludeBackupId,
  autoSuggestDestination = false,
  copyOf = null,
  allowBulk = false,
  onBulkSubmit,
}: BackupConfigFormProps) {
  const isCopyMode = Boolean(copyOf)
  const bulkAllowed = allowBulk && mode === "create" && !isCopyMode
  const [formData, setFormData] = useState<BackupFormData>(initialData)
  const [destinationTouched, setDestinationTouched] = useState(
    !autoSuggestDestination || Boolean(initialData.destinationPath.trim())
  )
  const [testingDb, setTestingDb] = useState(false)
  const [listingDatabases, setListingDatabases] = useState(false)
  const [fillingContainerHints, setFillingContainerHints] = useState(false)
  const [apiError, setApiError] = useState<string | null>(null)
  const [apiFieldErrors, setApiFieldErrors] = useState<Record<string, string>>({})
  const [bulkVolumeMode, setBulkVolumeMode] = useState(false)
  const [bulkVolumeSelected, setBulkVolumeSelected] = useState<string[]>([])
  const [bulkDatabases, setBulkDatabases] = useState<string[] | null>(null)
  const [bulkDatabaseSelected, setBulkDatabaseSelected] = useState<string[]>([])
  const [passphraseConfirm, setPassphraseConfirm] = useState("")
  const [showPassphrase, setShowPassphrase] = useState(false)
  const [showDbPassword, setShowDbPassword] = useState(false)
  const [numberInputs, setNumberInputs] = useState<Record<NumberField, string>>({
    versionsToKeep: String(initialData.versionsToKeep),
    retentionMaxAge: String(initialData.retentionMaxAge),
    retentionMinKeep: String(initialData.retentionMinKeep),
    gfsKeepDaily: String(initialData.gfsKeepDaily),
    gfsKeepWeekly: String(initialData.gfsKeepWeekly),
    gfsKeepMonthly: String(initialData.gfsKeepMonthly),
  })
  const sourcePathMemory = useRef<Partial<Record<BackupFormData["sourceType"], string>>>({})
  const prePeerEncryption = useRef(false)
  const prePeerDedup = useRef(false)
  // New backups follow the dedup default (see defaultEnableDedup) as the
  // source type and endpoints change, until the operator ticks the box.
  const dedupTouched = useRef(
    mode === "edit" ||
      isCopyMode ||
      initialData.enableDedup !== defaultEnableDedup(initialData)
  )
  const versioningTouched = useRef(
    mode === "edit" ||
      isCopyMode ||
      initialData.enableVersioning !==
        defaultEnableVersioning({
          destinationKind: initialData.destinationKind,
          enableFileRetention: initialData.enableFileRetention,
          deleteExtraneous: initialData.deleteExtraneous,
        })
  )
  const prePeerDeleteExtraneous = useRef(false)
  const prePeerVersioning = useRef(true)
  // Database connection fields the operator edited; a container pick may
  // replace every field the operator did not touch.
  const dbTouchedFields = useRef<Set<DbHintField>>(new Set())
  const formDataRef = useRef(formData)
  useEffect(() => {
    formDataRef.current = formData
  }, [formData])
  const backupsQuery = useBackups()
  const s3ProfilesQuery = useS3Profiles()
  const s3Profiles = s3ProfilesQuery.data || []
  const gitReposQuery = useGitRepos()
  const gitRepos = gitReposQuery.data || []
  const peersQuery = usePeers()
  const activePeers = (peersQuery.data?.peers || []).filter((p) => p.status === "active")
  const selectedPeer = activePeers.find((p) => p.id === formData.destinationPeerId) || null
  const encryptionQuery = useEncryption()
  const [showPeerAdvanced, setShowPeerAdvanced] = useState(false)
  const peerNeedsEncryptionKey =
    formData.destinationKind === "peer" &&
    !encryptionQuery.isLoading &&
    encryptionQuery.status != null &&
    !encryptionQuery.status.configured
  const friendLabel = selectedPeer?.name?.trim() || "your friend"
  const peerFolderName = formData.destinationPath || slugifyName(formData.name || "backup")
  const settingsQuery = useSettings()
  const encryption = useEncryption()
  const storageRootQuery = useQuery({
    queryKey: ["backups", "storage-root"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const response = await fetch("/api/backups/storage-root")
      if (!response.ok) {
        throw new Error("Failed to load storage root")
      }
      return response.json() as Promise<{
        storageRoot: string
        allowedRoots?: string[]
        allowArbitraryLocalPaths?: boolean
        inContainer?: boolean
      }>
    },
  })
  const storageRoot = storageRootQuery.data?.storageRoot || getSuggestStorageRoot()
  const allowedStorageRoots = storageRootQuery.data?.allowedRoots || [storageRoot]
  const storageRootLoaded = Boolean(storageRootQuery.data)
  const inContainer = Boolean(storageRootQuery.data?.inContainer)
  const scheduleTimeZone = useMemo(() => {
    const raw = settingsQuery.settings.timezone?.trim() || DEFAULT_TIMEZONE
    return isValidTimezone(raw) ? raw : DEFAULT_TIMEZONE
  }, [settingsQuery.settings.timezone])
  // Bro retention presets: versions = scheduled runs inside each window (null = invalid cron).
  const retentionPresetOptions = useMemo(
    () =>
      RETENTION_WINDOW_PRESETS.map((preset) => ({
        ...preset,
        versions: versionsForRetentionWindow(formData.schedule, preset.days, scheduleTimeZone),
      })),
    [formData.schedule, scheduleTimeZone]
  )
  const matchedRetentionPreset =
    retentionPresetOptions.find((preset) => preset.versions === formData.versionsToKeep) ?? null
  // Peer destinations force versioning on; the checkbox is disabled but stays checked.
  const versioningOn = formData.enableVersioning || formData.destinationKind === "peer"
  const gfsPolicy: GfsRetentionPolicy = {
    keepDaily: formData.gfsKeepDaily,
    keepWeekly: formData.gfsKeepWeekly,
    keepMonthly: formData.gfsKeepMonthly,
  }
  const nextCronDate = useMemo(
    () => getNextCronDate(formData.schedule, scheduleTimeZone),
    [formData.schedule, scheduleTimeZone]
  )
  const cronFieldCount = formData.schedule.trim()
    ? formData.schedule.trim().split(/\s+/).length
    : 0
  const cronInvalid = cronFieldCount !== 5 || !nextCronDate
  const scheduleLabel = formatCronExpression(formData.schedule)
  const nextRunPreview = useMemo(() => {
    if (settingsQuery.isLoading || !nextCronDate) return null
    return formatInTimezone(nextCronDate, scheduleTimeZone)
  }, [nextCronDate, scheduleTimeZone, settingsQuery.isLoading])

  const volumesQuery = useServerDockerVolumes(
    formData.sourceKind === "server" && formData.sourceType === "docker_volume"
      ? formData.serverId
      : ""
  )
  const localVolumesQuery = useLocalDockerVolumes(
    formData.sourceKind === "local" && formData.sourceType === "docker_volume"
  )
  const activeVolumesQuery =
    formData.sourceKind === "local" ? localVolumesQuery : volumesQuery

  const volumeHostSignature = `${formData.sourceKind}|${formData.serverId}|${formData.sourceType}`
  const previousVolumeHostSignature = useRef(volumeHostSignature)
  useEffect(() => {
    if (previousVolumeHostSignature.current === volumeHostSignature) return
    previousVolumeHostSignature.current = volumeHostSignature
    setBulkVolumeSelected([])
    if (!bulkAllowed || formData.sourceType !== "docker_volume") {
      setBulkVolumeMode(false)
    }
  }, [volumeHostSignature, bulkAllowed, formData.sourceType])

  const dbProbeSignature = [
    formData.sourceKind,
    formData.serverId,
    formData.dbEngine,
    formData.dbClient,
    formData.dbContainer,
    formData.dbHost,
    formData.dbPort,
    formData.dbUser,
  ].join("|")
  const previousDbProbeSignature = useRef(dbProbeSignature)
  useEffect(() => {
    if (previousDbProbeSignature.current === dbProbeSignature) return
    previousDbProbeSignature.current = dbProbeSignature
    setBulkDatabases(null)
    setBulkDatabaseSelected([])
  }, [dbProbeSignature])

  const bulkVolumeRequested =
    bulkAllowed && formData.sourceType === "docker_volume" && bulkVolumeMode
  const bulkVolumeActive =
    bulkVolumeRequested && bulkVolumeSelected.length > 0
  const bulkDatabaseActive =
    bulkAllowed &&
    formData.sourceType === "database" &&
    formData.dbEngine !== "sqlite" &&
    bulkDatabaseSelected.length > 0
  const bulkActive = bulkVolumeActive || bulkDatabaseActive
  const bulkItems: BulkBackupItem[] = bulkVolumeActive
    ? bulkVolumeSelected.map((volumeName) => ({ volumeName }))
    : bulkDatabaseActive
      ? bulkDatabaseSelected.map((databaseName) => ({ databaseName }))
      : []

  const showDbContainerPicker =
    (formData.sourceKind === "server" || formData.sourceKind === "local") &&
    formData.sourceType === "database" &&
    formData.dbClient === "docker"

  const containersQuery = useServerDockerContainers(
    formData.serverId,
    showDbContainerPicker && formData.sourceKind === "server"
  )
  const localContainersQuery = useLocalDockerContainers(
    showDbContainerPicker && formData.sourceKind === "local"
  )
  const activeContainersQuery =
    formData.sourceKind === "local" ? localContainersQuery : containersQuery
  const containersErrorCode = (
    activeContainersQuery.error as (Error & { code?: string }) | null
  )?.code

  const showStopContainers =
    !isCopyMode &&
    (formData.sourceKind === "local" || formData.sourceKind === "server") &&
    (formData.sourceType === "path" || formData.sourceType === "docker_volume")
  // Asked for by the user: most folders have nothing to do with Docker, and
  // listing means an SSH session (and an error on a host without Docker).
  const stopContainersHost = `${formData.sourceKind}:${formData.serverId ?? ""}`
  const [stopContainersListedFor, setStopContainersListedFor] = useState<string | null>(null)
  const showStopContainersList =
    formData.stopContainers.length > 0 || stopContainersListedFor === stopContainersHost
  const stopServerPathContainersQuery = useServerDockerContainers(
    formData.serverId,
    showStopContainers &&
      showStopContainersList &&
      formData.sourceType === "path" &&
      formData.sourceKind === "server"
  )
  const stopLocalPathContainersQuery = useLocalDockerContainers(
    showStopContainers &&
      showStopContainersList &&
      formData.sourceType === "path" &&
      formData.sourceKind === "local"
  )
  const stopPathContainersQuery =
    formData.sourceKind === "local"
      ? stopLocalPathContainersQuery
      : stopServerPathContainersQuery
  const stopServerVolumeContainersQuery = useServerVolumeContainers(
    formData.serverId,
    formData.sourcePath,
    showStopContainers &&
      formData.sourceType === "docker_volume" &&
      formData.sourceKind === "server"
  )
  const stopLocalVolumeContainersQuery = useLocalVolumeContainers(
    formData.sourcePath,
    showStopContainers &&
      formData.sourceType === "docker_volume" &&
      formData.sourceKind === "local"
  )
  const stopVolumeContainersQuery =
    formData.sourceKind === "local"
      ? stopLocalVolumeContainersQuery
      : stopServerVolumeContainersQuery

  const sourceServer = servers.find((s) => s.id === formData.serverId)
  const destServer = servers.find((s) => s.id === formData.destinationServerId)
  const destS3Profile = s3Profiles.find((p) => p.id === formData.destinationS3ProfileId)
  const passwordOnlyTransferServers = jobTransfersThroughServer({
    sourceKind: formData.sourceKind,
    destinationKind: formData.destinationKind,
  })
    ? [
        formData.sourceKind === "server" && sourceServer?.authType === "password"
          ? sourceServer
          : null,
        formData.destinationKind === "server" && destServer?.authType === "password"
          ? destServer
          : null,
      ].filter((server): server is Server => Boolean(server))
    : []

  useEffect(() => {
    if (!autoSuggestDestination || destinationTouched) {
      return
    }
    if (formData.destinationKind === "peer") {
      // Folder name on the friend's disk defaults to the config slug.
      if (!formData.name.trim()) return
      const suggested = slugifyName(formData.name)
      setFormData((prev) =>
        prev.destinationPath === suggested ? prev : { ...prev, destinationPath: suggested }
      )
      return
    }
    if (formData.destinationKind !== "local") {
      return
    }

    const destinationOptions = {
      destinationKind: formData.destinationKind,
      destinationServerId: formData.destinationServerId || null,
      destinationS3ProfileId: formData.destinationS3ProfileId || null,
      destinationPeerId: formData.destinationPeerId || null,
      destinationServer: destServer
        ? { host: destServer.host, port: destServer.port, username: destServer.username }
        : null,
      destinationS3Profile: destS3Profile
        ? { endpoint: destS3Profile.endpoint, bucket: destS3Profile.bucket }
        : null,
    }
    const makeUnique = (base: string) => {
      let candidate = base
      let suffix = 2
      while (
        backupsQuery.data &&
        findExactConflictInList(
          backupsQuery.data,
          candidate,
          excludeBackupId,
          destinationOptions
        )
      ) {
        candidate = `${base}-${suffix}`
        suffix += 1
        if (suffix > 100) break
      }
      return candidate
    }

    if (formData.sourceKind === "git") {
      const repo = gitRepos.find((r) => r.id === formData.sourceGitRepoId)
      const slug = slugifyName(repo?.name || formData.name || "repo")
      const suggested = makeUnique(`${storageRoot}/git/${slug}`)
      setFormData((prev) =>
        prev.destinationPath === suggested ? prev : { ...prev, destinationPath: suggested }
      )
      return
    }
    if (!formData.name.trim()) {
      return
    }
    const base = suggestDestinationPath({
      serverName:
        sourceServer?.name || (formData.sourceKind === "local" ? "local" : "server"),
      backupName: formData.name,
      storageRoot,
    })
    const suggested = makeUnique(base)
    setFormData((prev) =>
      prev.destinationPath === suggested ? prev : { ...prev, destinationPath: suggested }
    )
  }, [
    autoSuggestDestination,
    destinationTouched,
    formData.destinationKind,
    formData.name,
    formData.sourceKind,
    formData.sourceGitRepoId,
    formData.destinationServerId,
    formData.destinationS3ProfileId,
    formData.destinationPeerId,
    destServer,
    destS3Profile,
    sourceServer?.name,
    gitRepos,
    backupsQuery.data,
    excludeBackupId,
    storageRoot,
  ])

  const destinationConflict = useMemo(() => {
    if (!formData.destinationPath.trim() || !backupsQuery.data) {
      return null
    }
    return findExactConflictInList(
      backupsQuery.data,
      formData.destinationPath,
      excludeBackupId,
      {
        destinationKind: formData.destinationKind,
        destinationServerId: formData.destinationServerId || null,
        destinationS3ProfileId: formData.destinationS3ProfileId || null,
        destinationPeerId: formData.destinationPeerId || null,
        destinationServer: destServer
          ? { host: destServer.host, port: destServer.port, username: destServer.username }
          : null,
        destinationS3Profile: destS3Profile
          ? { endpoint: destS3Profile.endpoint, bucket: destS3Profile.bucket }
          : null,
      }
    )
  }, [
    backupsQuery.data,
    formData.destinationPath,
    formData.destinationKind,
    formData.destinationServerId,
    formData.destinationS3ProfileId,
    formData.destinationPeerId,
    destServer,
    destS3Profile,
    excludeBackupId,
  ])

  const destinationOverlaps = useMemo(() => {
    if (!formData.destinationPath.trim() || !backupsQuery.data) {
      return []
    }
    return findNestedOverlapsInList(
      backupsQuery.data,
      formData.destinationPath,
      excludeBackupId,
      {
        destinationKind: formData.destinationKind,
        destinationServerId: formData.destinationServerId || null,
        destinationS3ProfileId: formData.destinationS3ProfileId || null,
        destinationPeerId: formData.destinationPeerId || null,
        destinationServer: destServer
          ? { host: destServer.host, port: destServer.port, username: destServer.username }
          : null,
        destinationS3Profile: destS3Profile
          ? { endpoint: destS3Profile.endpoint, bucket: destS3Profile.bucket }
          : null,
      }
    )
  }, [
    backupsQuery.data,
    formData.destinationPath,
    formData.destinationKind,
    formData.destinationServerId,
    formData.destinationS3ProfileId,
    formData.destinationPeerId,
    destServer,
    destS3Profile,
    excludeBackupId,
  ])

  const bulkTargets = useMemo(() => {
    if (!bulkAllowed || !bulkActive) return []
    const items: BulkBackupItem[] = bulkVolumeActive
      ? bulkVolumeSelected.map((volumeName) => ({ volumeName }))
      : bulkDatabaseSelected.map((databaseName) => ({ databaseName }))
    const destinationOptions = {
      destinationKind: formData.destinationKind,
      destinationServerId: formData.destinationServerId || null,
      destinationS3ProfileId: formData.destinationS3ProfileId || null,
      destinationPeerId: formData.destinationPeerId || null,
      destinationServer: destServer
        ? { host: destServer.host, port: destServer.port, username: destServer.username }
        : null,
      destinationS3Profile: destS3Profile
        ? { endpoint: destS3Profile.endpoint, bucket: destS3Profile.bucket }
        : null,
    }
    return deriveBulkTargets(
      {
        kind: bulkVolumeActive ? "volume" : "database",
        templateName: formData.name,
        templateDestination: formData.destinationPath,
        destinationKind: formData.destinationKind,
        items,
      },
      (destinationPath) =>
        Boolean(
          findExactConflictInList(
            backupsQuery.data || [],
            destinationPath,
            excludeBackupId,
            destinationOptions
          )
        )
    )
  }, [
    bulkAllowed,
    bulkActive,
    bulkVolumeActive,
    bulkVolumeSelected,
    bulkDatabaseSelected,
    formData.name,
    formData.destinationPath,
    formData.destinationKind,
    formData.destinationServerId,
    formData.destinationS3ProfileId,
    formData.destinationPeerId,
    destServer,
    destS3Profile,
    backupsQuery.data,
    excludeBackupId,
  ])

  const volumeCoveredBy = (volumeName: string) =>
    findVolumeCoverName(
      backupsQuery.data || [],
      { sourceKind: formData.sourceKind, serverId: formData.serverId },
      volumeName
    )
  const databaseCoveredBy = (databaseName: string) =>
    findDatabaseCoverName(
      backupsQuery.data || [],
      {
        sourceKind: formData.sourceKind,
        serverId: formData.serverId,
        dbEngine: formData.dbEngine,
        dbClient: formData.dbClient,
        dbContainer: formData.dbContainer,
        dbHost: formData.dbHost,
        dbPort: formData.dbPort,
      },
      databaseName
    )

  const summary = `${endpointLabel(
    formData.sourceKind,
    formData.serverId,
    servers,
    formData.sourceS3ProfileId,
    s3Profiles,
    "",
    activePeers,
    formData.sourceType === "docker_volume"
      ? `volume:${formData.sourcePath || "…"}`
      : formData.sourceType === "database"
        ? `db:${formData.sourcePath || "…"}`
        : formData.sourceType === "lazybackup_instance"
          ? "LazyBackup data"
          : formData.sourceType === "git_repo"
            ? "mirror"
            : formData.sourcePath || "…",
    formData.sourceGitRepoId,
    gitRepos
  )} → ${endpointLabel(
    formData.destinationKind,
    formData.destinationServerId,
    servers,
    formData.destinationS3ProfileId,
    s3Profiles,
    formData.destinationPeerId,
    activePeers,
    formData.destinationPath || "…"
  )}`

  const canSwap =
    formData.sourceType === "path" &&
    formData.sourceKind !== "git" &&
    formData.destinationKind !== "peer" &&
    !(
      formData.sourceKind === formData.destinationKind &&
      formData.serverId === formData.destinationServerId &&
      formData.sourceS3ProfileId === formData.destinationS3ProfileId
    )

  const swapUnavailableReason = canSwap
    ? null
    : formData.sourceKind === "git"
      ? "Git sources cannot be swapped."
      : formData.destinationKind === "peer"
        ? "Bro destinations cannot be swapped."
        : formData.sourceType !== "path"
          ? "Swap is only available for filesystem path sources."
          : "Source and destination are the same endpoint."

  const destinationConflictPath = destinationConflict
    ? backupsQuery.data?.find((backup) => backup.id === destinationConflict.id)?.destinationPath
    : undefined

  const localDestinationOutsideStorageRoot = Boolean(
    formData.destinationKind === "local" &&
      formData.destinationPath.trim() &&
      storageRootLoaded &&
      !isLocalPathInsideStorageRoots(formData.destinationPath, allowedStorageRoots)
  )
  const localDestinationOutsideRoot =
    localDestinationOutsideStorageRoot &&
    !storageRootQuery.data?.allowArbitraryLocalPaths

  const instanceDestinationNeedsPassphrase =
    formData.sourceType === "lazybackup_instance" &&
    (formData.destinationKind !== "local" ||
      (storageRootLoaded &&
        !isLocalPathInsideStorageRoots(formData.destinationPath, allowedStorageRoots)))

  const instancePassphraseMissing =
    instanceDestinationNeedsPassphrase &&
    !formData.instanceBackupPassphrase.trim() &&
    !formData.hasInstanceBackupPassphrase

  const passphraseMismatch =
    formData.sourceType === "lazybackup_instance" &&
    Boolean(formData.instanceBackupPassphrase) &&
    passphraseConfirm !== formData.instanceBackupPassphrase

  // Instance archives use their passphrase wrap, never the age vault, even for Bro.
  const encryptionForcedOn =
    formData.destinationKind === "peer" && formData.sourceType !== "lazybackup_instance"
  const preserveMetadataAvailable =
    !isCopyMode &&
    preserveMetadataCombinationIssue({
      sourceType: formData.sourceType,
      sourceKind: formData.sourceKind,
      destinationKind: formData.destinationKind,
      enableDedup: formData.enableDedup,
      enableEncryption: formData.enableEncryption || encryptionForcedOn,
    }) === null
  const dedupUnsupportedReason =
    formData.sourceType === "lazybackup_instance"
      ? "Not available for LazyBackup instance backups."
      : null
  const encryptionNeedsKey =
    formData.sourceType !== "lazybackup_instance" &&
    (formData.enableEncryption || encryptionForcedOn) &&
    !encryption.isLoading &&
    Boolean(encryption.status) &&
    !encryption.status?.configured

  const showExcludePatterns =
    !isCopyMode &&
    formData.sourceType !== "database" &&
    formData.sourceType !== "lazybackup_instance" &&
    formData.sourceType !== "git_repo"
  const showCommands =
    !isCopyMode &&
    formData.sourceKind !== "s3" &&
    formData.sourceKind !== "git" &&
    formData.sourceType !== "lazybackup_instance"

  const fieldError = (key: string) => apiFieldErrors[key]

  function fieldElementId(field: string): string | null {
    switch (field) {
      case "name":
        return "name"
      case "schedule":
        return "schedule"
      case "sourcePath":
        return formData.sourceType === "database"
          ? "db-name"
          : formData.sourceType === "docker_volume"
            ? "from-volume"
            : "from-path"
      case "destinationPath":
        return "to-path"
      case "serverId":
        return "from-server-select"
      case "sourceS3ProfileId":
        return "from-s3-select"
      case "sourceGitRepoId":
        return "from-git-select"
      case "destinationServerId":
        return "to-server-select"
      case "destinationS3ProfileId":
        return "to-s3-select"
      case "destinationPeerId":
        return "to-peer-select"
      case "sourceType":
        return "from-source-type"
      case "sourceKind":
        return "from-local"
      case "destinationKind":
        return "to-local"
      case "dbEngine":
        return "db-engine"
      case "dbClient":
        return "db-client"
      case "dbContainer":
        return "db-container"
      case "dbUser":
        return "db-user"
      case "dbPort":
        return "db-port"
      case "excludePatterns":
        return "excludePatterns"
      case "stopContainers":
        return "stop-containers"
      case "includePaths":
        return "includePaths"
      case "preBackupCommands":
        return "preBackupCommands"
      case "postBackupCommands":
        return "postBackupCommands"
      case "onFailureCommands":
        return "onFailureCommands"
      case "instanceBackupPassphrase":
        return "instanceBackupPassphrase"
      case "enableFileRetention":
        return "enableFileRetention"
      case "versionsToKeep":
        return "versionsToKeep"
      case "versionRetentionMode":
        return "versionRetentionMode-count"
      case "gfsKeepDaily":
        return "gfsKeepDaily"
      case "gfsKeepWeekly":
        return "gfsKeepWeekly"
      case "gfsKeepMonthly":
        return "gfsKeepMonthly"
      case "retentionMaxAge":
        return "retentionMaxAge"
      case "retentionMinKeep":
        return "retentionMinKeep"
      case "bandwidthLimitKbps":
        return "bandwidthLimit"
      case "runTimeoutMinutes":
        return "runTimeoutMinutes"
      case "restoreTestIntervalDays":
        return "restoreTestIntervalDays"
      case "restoreTestImage":
        return "restoreTestImage"
      case "successPingUrl":
        return "successPingUrl"
      default:
        return null
    }
  }

  function fieldLabel(field: string): string {
    const labels: Record<string, string> = {
      name: "Backup name",
      schedule: "Schedule",
      sourcePath:
        formData.sourceType === "database"
          ? formData.dbEngine === "sqlite"
            ? "SQLite file path"
            : "Database name"
          : formData.sourceType === "docker_volume"
            ? "Docker volume"
            : "Source path",
      destinationPath: "Destination path",
      serverId: "Source server",
      sourceS3ProfileId: "Source S3 profile",
      sourceGitRepoId: "Git repository",
      destinationServerId: "Destination server",
      destinationS3ProfileId: "Destination S3 profile",
      destinationPeerId: "Bro peer",
      sourceType: "Source type",
      sourceKind: "Source kind",
      destinationKind: "Destination kind",
      dbEngine: "Database engine",
      dbClient: "Database client",
      dbContainer: "Database container",
      dbUser: "Database user",
      dbPort: "Database port",
      excludePatterns: "Exclude patterns",
      includePaths: "Only these folders",
      preBackupCommands: "Pre-backup commands",
      postBackupCommands: "Post-backup commands",
      onFailureCommands: "On-failure commands",
      instanceBackupPassphrase: "Archive passphrase",
      enableFileRetention: "File retention",
      retentionMaxAge: "Retention max age",
      retentionMinKeep: "Retention min keep",
      versionsToKeep: "Versions to keep",
      bandwidthLimitKbps: "Bandwidth limit",
      runTimeoutMinutes: "Run time limit",
      restoreTestIntervalDays: "Restore test interval",
      restoreTestImage: "Restore test image",
      successPingUrl: "Success ping URL",
      versionRetentionMode: "Version retention",
      gfsKeepDaily: "Daily versions",
      gfsKeepWeekly: "Weekly versions",
      gfsKeepMonthly: "Monthly versions",
    }
    return labels[field] || field
  }

  function focusFirstInvalidField(errors: Record<string, string>) {
    for (const field of Object.keys(errors)) {
      const id = fieldElementId(field)
      if (!id) continue
      const element = document.getElementById(id)
      if (element) {
        element.focus()
        element.scrollIntoView({ block: "center" })
        return
      }
    }
  }

  function rememberSourcePath(data: BackupFormData) {
    if (data.sourceKind === "s3" || data.sourceKind === "git") return
    if (data.sourceType === "lazybackup_instance" || data.sourceType === "git_repo") return
    sourcePathMemory.current[data.sourceType] = data.sourcePath
  }

  function updateField<K extends keyof BackupFormData>(key: K, value: BackupFormData[K]) {
    setApiError(null)
    setApiFieldErrors({})
    if (
      formDataRef.current.sourceType === "database" &&
      DB_HINT_FIELDS.includes(key as DbHintField)
    ) {
      dbTouchedFields.current.add(key as DbHintField)
    }
    setFormData((prev) => {
      const next = { ...prev, [key]: value }
      if (key === "sourceKind" && value !== prev.sourceKind) {
        rememberSourcePath(prev)
        const nextKind = value as SourceKind
        next.serverId = nextKind === "server" ? prev.serverId : ""
        next.sourceS3ProfileId = nextKind === "s3" ? prev.sourceS3ProfileId : ""
        next.sourceGitRepoId = nextKind === "git" ? prev.sourceGitRepoId : ""
        if (nextKind !== "local" && nextKind !== "server") next.includePaths = ""
        if (nextKind === "s3") {
          next.sourceType = "path"
          next.sourcePath = normalizePrefixPath(
            sourcePathMemory.current.path ??
              (prev.sourceType === "path" && prev.sourceKind !== "s3"
                ? prev.sourcePath
                : "")
          )
          next.deleteExtraneous = false
        } else if (nextKind === "git") {
          next.sourceType = "git_repo"
          next.sourcePath = "git-mirror"
          next.deleteExtraneous = false
        } else if (prev.sourceKind === "s3" || prev.sourceKind === "git") {
          next.sourceType = "path"
          next.sourcePath = sourcePathMemory.current.path ?? ""
        } else if (prev.sourceType === "lazybackup_instance") {
          next.sourceType = "path"
          next.sourcePath = sourcePathMemory.current.path ?? ""
        }
        if (
          (nextKind === "local" || nextKind === "server") &&
          (prev.sourceKind === "local" || prev.sourceKind === "server") &&
          next.sourceType === "docker_volume"
        ) {
          // Volumes differ per Docker daemon; never carry one across hosts.
          next.sourcePath = ""
          sourcePathMemory.current.docker_volume = ""
        }
        if (next.sourceType !== "path") {
          next.deleteExtraneous = false
        }
        if (next.sourceType === "database" && next.dbClient === "docker") {
          next.dbContainer = ""
        }
      }
      if (key === "destinationKind" && value !== prev.destinationKind) {
        const nextKind = value as EndpointKind
        next.destinationServerId = nextKind === "server" ? prev.destinationServerId : ""
        next.destinationS3ProfileId = nextKind === "s3" ? prev.destinationS3ProfileId : ""
        next.destinationPeerId = nextKind === "peer" ? prev.destinationPeerId : ""
        if (nextKind === "peer") {
          prePeerEncryption.current = prev.enableEncryption
          prePeerDedup.current = prev.enableDedup
          prePeerDeleteExtraneous.current = prev.deleteExtraneous
          prePeerVersioning.current = prev.enableVersioning
          next.enableEncryption = next.sourceType !== "lazybackup_instance"
          next.enableDedup =
            next.sourceType === "lazybackup_instance" ? false : prev.enableDedup
          next.deleteExtraneous = false
          // Friend backups must not overwrite the only off-site copy.
          next.enableVersioning = true
          next.enableFileRetention = false
          if (!destinationTouched || !next.destinationPath) {
            // Folder name on the friend's disk defaults to the config slug.
            next.destinationPath = slugifyName(next.name || "backup")
          }
        } else {
          if (prev.destinationKind === "peer") {
            next.enableEncryption = prePeerEncryption.current
            next.enableDedup =
              next.sourceType === "lazybackup_instance" ? false : prePeerDedup.current
            next.deleteExtraneous = prePeerDeleteExtraneous.current
            next.enableVersioning = prePeerVersioning.current
            if (
              (nextKind === "local" || nextKind === "server") &&
              next.destinationPath &&
              !next.destinationPath.startsWith("/")
            ) {
              next.destinationPath = `/${next.destinationPath}`
            }
          }
          if (
            nextKind === "local" &&
            prev.destinationKind === "s3" &&
            next.destinationPath &&
            !next.destinationPath.startsWith("/")
          ) {
            next.destinationPath = `/${next.destinationPath}`
          }
          if (nextKind === "s3") {
            next.destinationPath = normalizePrefixPath(prev.destinationPath)
            next.deleteExtraneous = false
          }
          if (!destinationTouched) {
            // Leaving a peer destination: drop its folder slug so the normal
            // auto-suggestion can fill in a valid path for the new endpoint.
            next.destinationPath = ""
          }
        }
      }
      if (
        key === "destinationPath" &&
        (prev.destinationKind === "s3" || prev.destinationKind === "peer")
      ) {
        next.destinationPath = normalizePrefixPath(value as string)
      }
      if (key === "sourcePath" && prev.sourceKind === "s3") {
        next.sourcePath = normalizePrefixPath(value as string)
      }
      if (key === "enableEncryption" && value === true) {
        next.deleteExtraneous = false
      }
      if (key === "enableDedup") {
        dedupTouched.current = true
        if (value === true) next.deleteExtraneous = false
      }
      if (key === "deleteExtraneous" && value === true) {
        // An exact mirror only makes sense without version folders.
        next.enableVersioning = false
      }
      if (key === "sourceType" && value !== prev.sourceType) {
        rememberSourcePath(prev)
        const nextType = value as BackupFormData["sourceType"]
        if (nextType === "lazybackup_instance") {
          next.sourceKind = "local"
          next.serverId = ""
          next.sourceS3ProfileId = ""
          next.sourceGitRepoId = ""
          next.sourcePath = "lazybackup-instance"
          next.enableEncryption = false
          next.enableDedup = false
          if (!next.name) next.name = "LazyBackup instance"
          if (!next.destinationPath) {
            next.destinationPath =
              next.destinationKind === "s3" ? "backups/_lazybackup" : "/backups/_lazybackup"
          }
        } else if (nextType === "git_repo") {
          next.sourcePath = "git-mirror"
        } else if (nextType === "path" && prev.sourceKind === "s3") {
          next.sourcePath = normalizePrefixPath(prev.sourcePath)
        } else {
          next.sourcePath = sourcePathMemory.current[nextType] ?? ""
        }
        if (nextType === "database") {
          if (!next.dbHost) next.dbHost = "127.0.0.1"
          if (!next.dbEngine) next.dbEngine = "postgres"
          if (!next.dbClient) next.dbClient = "native"
        }
        if (nextType !== "path") {
          next.deleteExtraneous = false
          next.includePaths = ""
        }
        if (nextType !== "docker_volume") next.stopVolumeContainers = false
        if (nextType !== "path" || prev.sourceType !== "path") {
          next.stopContainers = []
        }
      }
      if (key === "dbEngine" && value === "sqlite") {
        next.dbClient = "native"
        next.dbContainer = ""
      }
      if (
        key === "serverId" &&
        value !== prev.serverId &&
        next.sourceType === "database"
      ) {
        next.dbContainer = ""
      }
      if (
        key === "serverId" &&
        value !== prev.serverId &&
        next.sourceType === "docker_volume"
      ) {
        next.sourcePath = ""
        sourcePathMemory.current.docker_volume = ""
      }
      if (key === "serverId" && value !== prev.serverId) {
        next.stopContainers = []
      }
      if (key === "sourceKind" && value !== prev.sourceKind) {
        if (value !== "local" && value !== "server") {
          next.stopContainers = []
          next.stopVolumeContainers = false
        } else if (
          (prev.sourceKind === "local" || prev.sourceKind === "server") &&
          value !== prev.sourceKind
        ) {
          next.stopContainers = []
        }
      }
      if (
        key === "name" &&
        next.destinationKind === "peer" &&
        !destinationTouched &&
        typeof value === "string"
      ) {
        next.destinationPath = slugifyName(value)
      }
      if (
        key === "sourceType" ||
        key === "sourceKind" ||
        key === "destinationKind" ||
        key === "deleteExtraneous" ||
        key === "enableFileRetention"
      ) {
        applyVersioningDefault(next)
      }
      if (key === "sourceType" || key === "sourceKind" || key === "destinationKind") {
        applyDedupDefault(next)
      }
      if (
        isCopyMode ||
        !next.preserveMetadata ||
        preserveMetadataCombinationIssue({
          sourceType: next.sourceType,
          sourceKind: next.sourceKind,
          destinationKind: next.destinationKind,
          enableDedup: next.enableDedup,
          enableEncryption: next.enableEncryption,
        }) !== null
      ) {
        next.preserveMetadata = false
      }
      return next
    })
  }

  function applyDedupDefault(next: BackupFormData) {
    if (dedupTouched.current) return
    next.enableDedup = defaultEnableDedup(next)
    if (next.enableDedup) next.deleteExtraneous = false
  }

  function applyVersioningDefault(next: BackupFormData) {
    if (versioningTouched.current) return
    if (next.destinationKind === "peer") {
      next.enableVersioning = true
      return
    }
    next.enableVersioning = defaultEnableVersioning({
      destinationKind: next.destinationKind,
      enableFileRetention: next.enableFileRetention,
      deleteExtraneous: next.deleteExtraneous,
    })
  }

  function handleSwap() {
    if (!canSwap) {
      return
    }
    setDestinationTouched(true)
    setFormData((prev) => {
      const nextDestinationKind: EndpointKind =
        prev.destinationKind === "peer" || prev.sourceKind === "git"
          ? "local"
          : prev.sourceKind
      const next: BackupFormData = {
        ...prev,
        sourceKind: prev.destinationKind,
        serverId: prev.destinationKind === "server" ? prev.destinationServerId : "",
        sourceS3ProfileId:
          prev.destinationKind === "s3" ? prev.destinationS3ProfileId : "",
        sourceGitRepoId: "",
        destinationKind: nextDestinationKind,
        destinationServerId: prev.sourceKind === "server" ? prev.serverId : "",
        destinationS3ProfileId: prev.sourceKind === "s3" ? prev.sourceS3ProfileId : "",
        destinationPeerId: "",
        sourcePath: prev.destinationPath,
        destinationPath: prev.sourcePath,
      }
      applyDedupDefault(next)
      applyVersioningDefault(next)
      if (
        !next.preserveMetadata ||
        preserveMetadataCombinationIssue({
          sourceType: next.sourceType,
          sourceKind: next.sourceKind,
          destinationKind: next.destinationKind,
          enableDedup: next.enableDedup,
          enableEncryption: next.enableEncryption,
        }) !== null
      ) {
        next.preserveMetadata = false
      }
      return next
    })
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setApiError(null)
    setApiFieldErrors({})
    if (bulkVolumeRequested && bulkVolumeSelected.length === 0) {
      toast.error("Select at least one volume")
      return
    }
    if (!bulkActive && destinationConflict) {
      toast.error(`Destination is already used by "${destinationConflict.name}"`)
      return
    }
    if (!isCopyMode && cronInvalid) {
      toast.error("Fix the schedule: enter a valid 5-field cron expression")
      document.getElementById("schedule")?.focus()
      return
    }
    if (!isCopyMode && formData.sourceKind === "server" && !formData.serverId) {
      toast.error("Select a source server")
      document.getElementById("from-server-select")?.focus()
      return
    }
    if (!isCopyMode && formData.sourceKind === "git" && !formData.sourceGitRepoId) {
      toast.error("Select a Git repository")
      document.getElementById("from-git-select")?.focus()
      return
    }
    if (formData.destinationKind === "server" && !formData.destinationServerId) {
      toast.error("Select a destination server")
      document.getElementById("to-server-select")?.focus()
      return
    }
    if (formData.destinationKind === "s3" && !formData.destinationS3ProfileId) {
      toast.error("Select a destination S3 profile")
      document.getElementById("to-s3-select")?.focus()
      return
    }
    if (formData.destinationKind === "peer" && !formData.destinationPeerId) {
      toast.error("Select a friend (Settings → Bro Space)")
      document.getElementById("to-peer-select")?.focus()
      return
    }
    if (formData.destinationKind === "peer" && peerNeedsEncryptionKey) {
      toast.error(missingEncryptionKeyMessage({ peerDestination: true }))
      return
    }
    if (instancePassphraseMissing) {
      toast.error("Add an archive passphrase for non-local instance backups")
      document.getElementById("instanceBackupPassphrase")?.focus()
      return
    }
    if (passphraseMismatch) {
      toast.error("Passphrase confirmation does not match")
      document.getElementById("instanceBackupPassphraseConfirm")?.focus()
      return
    }
    if (
      (formData.enableVersioning || formData.destinationKind === "peer") &&
      formData.versionRetentionMode === "gfs" &&
      formData.gfsKeepDaily + formData.gfsKeepWeekly + formData.gfsKeepMonthly <= 0
    ) {
      toast.error("Keep at least one daily, weekly or monthly version")
      document.getElementById("gfsKeepDaily")?.focus()
      return
    }
    try {
      if (bulkActive) {
        if (!formData.destinationPath.trim()) {
          toast.error("Destination path is required")
          return
        }
        if (!onBulkSubmit) {
          throw new Error("Creating several backups is not available here")
        }
        await onBulkSubmit(formData, bulkItems)
      } else {
        await onSubmit(formData)
      }
    } catch (error) {
      if (error instanceof ApiError) {
        setApiError(error.message)
        setApiFieldErrors(error.fieldErrors)
        toast.error(error.message)
        focusFirstInvalidField(error.fieldErrors)
        return
      }
      const message =
        error instanceof Error ? error.message : "Could not save the backup"
      setApiError(message)
      toast.error(message)
    }
  }

  async function handleListDatabases() {
    if (formData.sourceKind === "server" && !formData.serverId) {
      toast.error("Select a source server first")
      return
    }
    if (!formData.dbUser.trim()) {
      toast.error("Database user is required")
      return
    }
    if (formData.dbClient === "docker" && !formData.dbContainer.trim()) {
      toast.error("Container name is required for docker client mode")
      return
    }
    setListingDatabases(true)
    try {
      const res = await fetch("/api/backups/database/list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceKind: formData.sourceKind,
          serverId: formData.sourceKind === "server" ? formData.serverId : null,
          dbEngine: formData.dbEngine,
          dbClient: formData.dbClient,
          dbContainer:
            formData.dbClient === "docker" ? formData.dbContainer : null,
          dbHost: formData.dbHost || "127.0.0.1",
          dbPort: formData.dbPort ? Number(formData.dbPort) : null,
          dbUser: formData.dbUser,
          dbPassword: formData.dbPassword,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || "Could not list databases")
      }
      const databases = Array.isArray(data.databases)
        ? data.databases.filter(
            (name: unknown): name is string => typeof name === "string"
          )
        : []
      setBulkDatabases(databases)
      setBulkDatabaseSelected((prev) =>
        prev.filter((name) => databases.includes(name))
      )
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not list databases"
      )
    } finally {
      setListingDatabases(false)
    }
  }


  async function handleTestDatabase() {
    if (formData.sourceKind === "server" && !formData.serverId) {
      toast.error("Select a source server first")
      return
    }
    if (
      !formData.sourcePath.trim() ||
      (formData.dbEngine !== "sqlite" && !formData.dbUser.trim())
    ) {
      toast.error(
        formData.dbEngine === "sqlite"
          ? "SQLite file path is required"
          : "Database name and user are required"
      )
      return
    }
    if (formData.dbClient === "docker" && !formData.dbContainer.trim()) {
      toast.error("Container name is required for docker client mode")
      return
    }
    setTestingDb(true)
    try {
      const res = await fetch("/api/backups/database/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceKind: formData.sourceKind,
          serverId: formData.sourceKind === "server" ? formData.serverId : null,
          dbEngine: formData.dbEngine,
          dbClient: formData.dbClient,
          dbContainer: formData.dbClient === "docker" ? formData.dbContainer : null,
          dbHost: formData.dbHost || "127.0.0.1",
          dbPort: formData.dbPort ? Number(formData.dbPort) : null,
          dbUser: formData.dbUser,
          dbPassword: formData.dbPassword,
          sourcePath: formData.sourcePath,
          backupId: excludeBackupId,
          useStoredPassword: Boolean(formData.hasDbPassword && !formData.dbPassword.trim()),
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || "Connection test failed")
      }
      toast.success("Database connection OK")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection test failed")
    } finally {
      setTestingDb(false)
    }
  }

  async function applyContainerDbHints(containerName: string) {
    const hintSource =
      formData.sourceKind === "local" ? "local" : formData.serverId
    if (!hintSource || !containerName) return
    setFillingContainerHints(true)
    try {
      const hints = await fetchContainerDbHints(hintSource, containerName)
      const prev = formDataRef.current
      const { next, changed } = applyContainerDbHintsToForm(
        prev,
        hints,
        dbTouchedFields.current
      )
      const undo: Partial<BackupFormData> = {}
      for (const key of changed) {
        Object.assign(undo, { [key]: prev[key] })
      }
      setFormData({ ...next, dbContainer: containerName })
      if (hints.found) {
        const filledCount = changed.filter((key) => key !== "dbEngine").length
        toast.success(
          filledCount > 0
            ? `Filled ${filledCount} connection field${filledCount === 1 ? "" : "s"} from container env`
            : "Container selected — connection fields already filled",
          changed.length > 0
            ? {
                action: {
                  label: "Undo",
                  onClick: () =>
                    setFormData((current) => ({
                      ...current,
                      ...undo,
                      dbContainer: containerName,
                    })),
                },
              }
            : undefined
        )
      } else {
        toast.message("No DB env vars found — fill fields manually")
      }
    } catch (err) {
      setFormData((prev) => ({ ...prev, dbContainer: containerName }))
      toast.error(
        err instanceof Error ? err.message : "Could not inspect container"
      )
    } finally {
      setFillingContainerHints(false)
    }
  }

  function handleNumberInput(key: NumberField, raw: string) {
    setNumberInputs((prev) => ({ ...prev, [key]: raw }))
    const parsed = Number(raw)
    const min = key.startsWith("gfs") ? 0 : 1
    if (raw.trim() !== "" && Number.isFinite(parsed) && parsed >= min) {
      updateField(key, Math.trunc(parsed))
    }
  }

  function commitNumberInput(key: NumberField, min: number, max: number) {
    const raw = numberInputs[key]
    const parsed = Number(raw)
    const fallback = formData[key]
    const value =
      raw.trim() === "" || !Number.isFinite(parsed)
        ? fallback
        : Math.min(max, Math.max(min, Math.trunc(parsed)))
    setNumberInputs((prev) => ({ ...prev, [key]: String(value) }))
    if (value !== formData[key]) {
      setFormData((prev) => ({ ...prev, [key]: value }))
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className="space-y-6 [&_:is(input,select,textarea,button)]:scroll-mb-20"
    >
      {apiError && (
        <Alert variant="destructive">
          <AlertTriangleIcon className="h-4 w-4" />
          <AlertTitle>Could not save backup</AlertTitle>
          <AlertDescription>
            <p className="[overflow-wrap:anywhere]">{apiError}</p>
            {apiError.includes(CREATE_ENCRYPTION_KEY_FIRST) && (
              <p className="mt-1 text-xs">
                <Link
                  href="/settings?tab=encryption"
                  className="underline underline-offset-2"
                >
                  Settings → Encryption
                </Link>
              </p>
            )}
            {Object.keys(apiFieldErrors).length > 0 && (
              <ul className="mt-1 list-disc pl-4 text-xs">
                {Object.entries(apiFieldErrors).map(([field, message]) => (
                  <li key={field}>
                    <button
                      type="button"
                      className="underline underline-offset-2"
                      onClick={() => {
                        const id = fieldElementId(field)
                        if (id) document.getElementById(id)?.focus()
                      }}
                    >
                      {fieldLabel(field)}
                    </button>
                    : {message}
                  </li>
                ))}
              </ul>
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="space-y-2">
        <label htmlFor="name" className={labelClass}>
          Backup name
        </label>
        <input
          id="name"
          type="text"
          className={inputClass}
          value={formData.name}
          onChange={(e) => updateField("name", e.target.value)}
          required={!bulkActive && !bulkVolumeRequested}
          aria-invalid={Boolean(fieldError("name"))}
        />
        {bulkActive || bulkVolumeRequested ? (
          <p className="text-xs text-muted-foreground">
            Each backup is named after this plus its volume or database. Leave
            empty to use just the item name.
          </p>
        ) : null}
        <FieldError message={fieldError("name")} />
      </div>

      <FormSection
        title={isCopyMode ? "Copy destination" : "Transfer"}
        description={
          !isCopyMode && swapUnavailableReason
            ? `Swap unavailable: ${swapUnavailableReason}`
            : undefined
        }
        action={
          isCopyMode ? undefined : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleSwap}
              disabled={!canSwap}
              title={swapUnavailableReason || "Swap source and destination"}
            >
              <ArrowLeftRightIcon />
              Swap
            </Button>
          )
        }
      >
        <div className="flex flex-col lg:flex-row items-stretch gap-3">
          {isCopyMode ? (
            <div className="flex min-w-0 flex-1 flex-col justify-center rounded-md border border-dashed bg-muted/30 p-4">
              <p className="flex items-center gap-2 text-sm font-medium">
                <CopyIcon className="h-4 w-4 shrink-0" />
                Copy of {copyOf?.name}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                Reads the parent&apos;s latest successful backup and writes it to the
                destination below after every parent run. The parent&apos;s source,
                schedule and pre-backup commands are not duplicated.
              </p>
            </div>
          ) : (
            <EndpointPanel
              title="From"
              kind={formData.sourceKind}
              onKindChange={(k) => updateField("sourceKind", k)}
              isSource
              allowPeer={false}
              serverId={formData.serverId}
              onServerChange={(id) => updateField("serverId", id)}
              servers={servers}
              s3ProfileId={formData.sourceS3ProfileId}
              onS3ProfileChange={(id) => updateField("sourceS3ProfileId", id)}
              s3Profiles={s3Profiles}
              s3ProfilesQuery={s3ProfilesQuery}
              gitRepoId={formData.sourceGitRepoId}
              onGitRepoChange={(id) => updateField("sourceGitRepoId", id)}
              gitRepos={gitRepos}
              gitReposQuery={gitReposQuery}
              peerId=""
              onPeerChange={() => {}}
              activePeers={[]}
              selectedPeer={null}
              configName={formData.name}
              peersQuery={peersQuery}
              sourceType={formData.sourceType}
              onSourceTypeChange={(type) => updateField("sourceType", type)}
              path={formData.sourcePath}
              onPathChange={(p) => updateField("sourcePath", p)}
              pathExtra={
                formData.sourceType === "path" &&
                (formData.sourceKind === "local" || formData.sourceKind === "server") ? (
                  <SourceIncludePathsField
                    value={formData.includePaths}
                    onChange={(value) => updateField("includePaths", value)}
                    error={fieldError("includePaths")}
                  />
                ) : undefined
              }
              volumesQuery={activeVolumesQuery}
              volumeBulk={
                bulkAllowed && formData.sourceType === "docker_volume"
                  ? {
                      active: bulkVolumeMode,
                      onActiveChange: (active) => {
                        setBulkVolumeMode(active)
                        if (!active) setBulkVolumeSelected([])
                      },
                      selected: bulkVolumeSelected,
                      onSelectedChange: setBulkVolumeSelected,
                      coveredBy: volumeCoveredBy,
                      preview:
                        bulkVolumeSelected.length > 0 ? (
                          <BulkTargetPreview
                            targets={bulkTargets}
                            destinationMissing={!formData.destinationPath.trim()}
                          />
                        ) : null,
                    }
                  : undefined
              }
              fieldErrors={apiFieldErrors}
              idPrefix="from"
              inContainer={inContainer}
            />
          )}

          <div className="flex lg:flex-col items-center justify-center shrink-0">
            <ArrowRightIcon className="h-5 w-5 text-muted-foreground rotate-90 lg:rotate-0" />
          </div>

          <EndpointPanel
            title="To"
            kind={formData.destinationKind}
            onKindChange={(k) => updateField("destinationKind", k as EndpointKind)}
            isSource={false}
            allowPeer
            serverId={formData.destinationServerId}
            onServerChange={(id) => updateField("destinationServerId", id)}
            servers={servers}
            s3ProfileId={formData.destinationS3ProfileId}
            onS3ProfileChange={(id) => updateField("destinationS3ProfileId", id)}
            s3Profiles={s3Profiles}
            s3ProfilesQuery={s3ProfilesQuery}
            gitRepoId=""
            onGitRepoChange={() => {}}
            gitRepos={[]}
            gitReposQuery={gitReposQuery}
            peerId={formData.destinationPeerId}
            onPeerChange={(id) => updateField("destinationPeerId", id)}
            activePeers={activePeers}
            selectedPeer={selectedPeer}
            peerFolderName={peerFolderName}
            friendLabel={friendLabel}
            configName={formData.name}
            onPathTouched={() => setDestinationTouched(true)}
            peersQuery={peersQuery}
            sourceType={formData.sourceType}
            onSourceTypeChange={(type) => updateField("sourceType", type)}
            path={formData.destinationPath}
            onPathChange={(p) => {
              setDestinationTouched(true)
              updateField("destinationPath", p)
            }}
            volumesQuery={activeVolumesQuery}
            fieldErrors={apiFieldErrors}
            idPrefix="to"
            inContainer={inContainer}
            containerDestinationWarning={
              inContainer && localDestinationOutsideStorageRoot
            }
          />
        </div>

        <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {isCopyMode
            ? `Copy of "${copyOf?.name}" → ${formData.destinationPath || "choose a destination"}`
            : summary}
        </p>

        {formData.destinationKind === "local" && (
          <p className="text-xs text-muted-foreground">
            Local destinations live on the LazyBackup host
            {storageRootLoaded ? (
              <>
                {" "}
                under <code className="[overflow-wrap:anywhere]">{storageRoot}</code>
              </>
            ) : null}
            {autoSuggestDestination ? " (suggested automatically until you edit it)" : ""}.
          </p>
        )}
        {localDestinationOutsideRoot && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Local destination is outside the storage root</AlertTitle>
            <AlertDescription>
              <p>
                This path is not under <code className="[overflow-wrap:anywhere]">{storageRoot}</code>. The backup will fail at
                run time unless <code className="[overflow-wrap:anywhere]">ALLOW_ARBITRARY_LOCAL_PATHS=true</code> is set on the
                server.
              </p>
            </AlertDescription>
          </Alert>
        )}
        {isLocalInstanceBackupDestination(formData) && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>{INSTANCE_LOCAL_DESTINATION_WARNING.title}</AlertTitle>
            <AlertDescription>{INSTANCE_LOCAL_DESTINATION_WARNING.description}</AlertDescription>
          </Alert>
        )}
        {formData.destinationKind === "server" && destServer && (
          <p className="text-xs text-muted-foreground">
            Files will be written on {destServer.name} ({destServer.host}).
          </p>
        )}
        {formData.destinationKind === "s3" && (
          <p className="text-xs text-muted-foreground">
            Objects are uploaded under the selected profile&apos;s bucket and prefix.
          </p>
        )}
        {formData.destinationKind === "peer" &&
          formData.sourceType !== "lazybackup_instance" && (
            <p className="text-xs text-muted-foreground">
              Encryption is turned on automatically for Bro destinations; the previous
              encryption choice is restored when you leave Bro.
            </p>
          )}
        {formData.destinationKind === "peer" &&
          formData.sourceType === "lazybackup_instance" && (
            <p className="text-xs text-muted-foreground">
              Encrypted with the archive passphrase. Keep the passphrase somewhere safe —
              you&apos;ll need it, plus a recovery kit from{" "}
              <Link href="/settings?tab=bro" className="underline underline-offset-4">
                Settings → Bro Space
              </Link>
              , to rebuild this instance from your friend&apos;s copy.
            </p>
          )}
        {instanceDestinationNeedsPassphrase && instancePassphraseMissing && (
          <Alert variant="destructive">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Archive passphrase required</AlertTitle>
            <AlertDescription>
              Instance backups to a non-local destination (or a local path outside the
              storage root) must be wrapped with a passphrase before they can run. Enter
              one in Archive passphrase below.
            </AlertDescription>
          </Alert>
        )}

        {formData.destinationKind === "peer" && peerNeedsEncryptionKey && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Encryption key required</AlertTitle>
            <AlertDescription>
              <p>
                {CREATE_ENCRYPTION_KEY_FIRST}. {FRIEND_ENCRYPTION_NOTE}{" "}
                <Link
                  href="/settings?tab=encryption"
                  className="underline underline-offset-2"
                >
                  Settings → Encryption
                </Link>
              </p>
            </AlertDescription>
          </Alert>
        )}

        {formData.destinationKind === "peer" &&
          !peerNeedsEncryptionKey &&
          encryptionQuery.status?.needsExportAck && (
            <Alert variant="warning">
              <AlertTriangleIcon className="h-4 w-4" />
              <AlertTitle>Back up your encryption key</AlertTitle>
              <AlertDescription>
                <p>
                  Without an offline copy of the key, you can&apos;t restore these
                  backups.{" "}
                  <Link
                    href="/settings?tab=encryption"
                    className="underline underline-offset-2"
                  >
                    Export it in Settings → Encryption
                  </Link>
                </p>
              </AlertDescription>
            </Alert>
          )}

        {destinationConflict && (
          <Alert variant="destructive">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Destination already in use</AlertTitle>
            <AlertDescription>
              <p>
                Backup &quot;{destinationConflict.name}&quot; already uses{" "}
                <code className="[overflow-wrap:anywhere]">{destinationConflictPath || "this destination"}</code>.
              </p>
            </AlertDescription>
          </Alert>
        )}
        {!destinationConflict && destinationOverlaps.length > 0 && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Overlapping destination</AlertTitle>
            <AlertDescription>
              <p>
                Nested under or contains:{" "}
                {destinationOverlaps.map((o) => o.name).join(", ")}. Exact duplicates are blocked;
                nested paths are allowed but can fight over the same files.
              </p>
            </AlertDescription>
          </Alert>
        )}

        {passwordOnlyTransferServers.length > 0 && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>SSH key required for this backup</AlertTitle>
            <AlertDescription>
              <p>
                Backups that move data through a server need SSH key authentication on{" "}
                {passwordOnlyTransferServers.map((server, index) => (
                  <span key={server.id}>
                    {index > 0 ? " and " : ""}
                    <Link
                      href={`/servers/${server.id}`}
                      className="underline underline-offset-2"
                    >
                      {server.name}
                    </Link>
                  </span>
                ))}. Password-only servers can still be tested and browsed. Open
                the server and use &quot;Switch to SSH key&quot; to install a key
                with the saved password.
              </p>
            </AlertDescription>
          </Alert>
        )}
      </FormSection>

      {formData.sourceType === "database" && (
        <FormSection
          title="Database connection"
          action={
            <LoadingButton
              type="button"
              variant="outline"
              size="sm"
              isLoading={testingDb}
              loadingText="Testing…"
              onClick={handleTestDatabase}
            >
              Test connection
            </LoadingButton>
          }
        >
          {formData.hasDbPassword && !formData.dbPassword.trim() && (
            <p className="text-xs text-muted-foreground">
              Testing uses the password stored with this backup; nothing is sent from
              the browser.
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <label className={labelClass} htmlFor="db-engine">
                Engine
              </label>
              <NativeSelect
                id="db-engine"
                value={formData.dbEngine}
                onChange={(e) =>
                  updateField(
                    "dbEngine",
                    e.target.value as "postgres" | "mysql" | "mariadb" | "sqlite"
                  )
                }
                aria-invalid={Boolean(fieldError("dbEngine"))}
              >
                <option value="postgres">PostgreSQL</option>
                <option value="mysql">MySQL</option>
                <option value="mariadb">MariaDB</option>
                <option value="sqlite">SQLite</option>
              </NativeSelect>
              <FieldError message={fieldError("dbEngine")} />
            </div>
            {formData.dbEngine !== "sqlite" && (
            <>
            <div className="space-y-1">
              <label className={labelClass} htmlFor="db-client">
                Client
              </label>
              <NativeSelect
                id="db-client"
                value={formData.dbClient}
                onChange={(e) =>
                  updateField("dbClient", e.target.value as "native" | "docker")
                }
                aria-invalid={Boolean(fieldError("dbClient"))}
              >
                <option value="native">Native (pg_dump / mysqldump on host)</option>
                <option value="docker">Docker exec (into container)</option>
              </NativeSelect>
              <FieldError message={fieldError("dbClient")} />
            </div>
            {formData.dbClient === "docker" && (
              <div className="space-y-2 sm:col-span-2">
                {showDbContainerPicker ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <label
                        className={labelClass}
                        htmlFor="db-container"
                      >
                        Container
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2"
                        disabled={
                          (formData.sourceKind === "server" && !formData.serverId) ||
                          activeContainersQuery.isFetching ||
                          fillingContainerHints
                        }
                        onClick={() => activeContainersQuery.refetch()}
                      >
                        {activeContainersQuery.isFetching ? (
                          <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCwIcon className="h-3.5 w-3.5" />
                        )}
                        <span className="ml-1">Refresh</span>
                      </Button>
                    </div>
                    <NativeSelect
                      id="db-container"
                      value={formData.dbContainer}
                      onChange={(e) => {
                        const name = e.target.value
                        if (!name) {
                          updateField("dbContainer", "")
                          return
                        }
                        void applyContainerDbHints(name)
                      }}
                      required
                      disabled={
                        (formData.sourceKind === "server" && !formData.serverId) ||
                        activeContainersQuery.isLoading ||
                        fillingContainerHints
                      }
                      aria-invalid={Boolean(fieldError("dbContainer"))}
                    >
                      <option value="">
                        {formData.sourceKind === "server" && !formData.serverId
                          ? "Select a server first"
                          : activeContainersQuery.isLoading
                            ? "Loading containers…"
                            : fillingContainerHints
                              ? "Reading container…"
                              : "Select a container"}
                      </option>
                      {formData.dbContainer &&
                        activeContainersQuery.data &&
                        !activeContainersQuery.data.includes(formData.dbContainer) && (
                          <option value={formData.dbContainer}>
                            {formData.dbContainer} (current)
                          </option>
                        )}
                      {(activeContainersQuery.data || []).map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </NativeSelect>
                    {activeContainersQuery.isError && (
                      <Alert variant="destructive">
                        <AlertTriangleIcon className="h-4 w-4" />
                        <AlertTitle>
                          {containersErrorCode === "docker_cli_missing"
                            ? "Docker is not available in this instance"
                            : "Could not list containers"}
                        </AlertTitle>
                        <AlertDescription>
                          {containersErrorCode === "docker_cli_missing"
                            ? "LazyBackup needs the Docker CLI to list local containers, and this environment does not have it. Install the Docker CLI, or add this host as a Server over SSH."
                            : activeContainersQuery.error instanceof Error
                              ? activeContainersQuery.error.message
                              : "Failed to load Docker containers"}
                        </AlertDescription>
                      </Alert>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Selecting a container fills connection fields from its env when
                      possible. Fields you edited are kept; Undo is offered.
                    </p>
                  </>
                ) : (
                  <>
                    <label
                      className={labelClass}
                      htmlFor="db-container"
                    >
                      Container name
                    </label>
                    <input
                      id="db-container"
                      type="text"
                      className={inputClass}
                      value={formData.dbContainer}
                      onChange={(e) => updateField("dbContainer", e.target.value)}
                      placeholder="postgres"
                      required
                      aria-invalid={Boolean(fieldError("dbContainer"))}
                    />
                  </>
                )}
                <FieldError message={fieldError("dbContainer")} />
              </div>
            )}
            </>
            )}
            {formData.dbEngine !== "sqlite" && (
              <>
                <div className="space-y-1">
                  <label className={labelClass} htmlFor="db-host">
                    Host
                  </label>
                  <input
                    id="db-host"
                    type="text"
                    className={inputClass}
                    value={formData.dbHost}
                    onChange={(e) => updateField("dbHost", e.target.value)}
                    placeholder="127.0.0.1"
                    aria-invalid={Boolean(fieldError("dbHost"))}
                  />
                  <FieldError message={fieldError("dbHost")} />
                </div>
                <div className="space-y-1">
                  <label className={labelClass} htmlFor="db-port">
                    Port (optional)
                  </label>
                  <input
                    id="db-port"
                    type="number"
                    min={1}
                    max={65535}
                    className={cn(inputClass, "w-32")}
                    value={formData.dbPort}
                    onChange={(e) => updateField("dbPort", e.target.value)}
                    placeholder={formData.dbEngine === "postgres" ? "5432" : "3306"}
                    aria-invalid={Boolean(fieldError("dbPort"))}
                  />
                  <FieldError message={fieldError("dbPort")} />
                </div>
                {formData.dbClient === "docker" && (
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    Host is the address as seen from inside the container. Leave
                    127.0.0.1 when dumping from the database container itself; use a
                    docker-network hostname or VPS private IP when the tools talk to a
                    DB elsewhere.
                  </p>
                )}
              </>
            )}
            <div className="space-y-1 sm:col-span-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className={labelClass} htmlFor="db-name">
                  {formData.dbEngine === "sqlite" ? "SQLite file path" : "Database name"}
                </label>
                {bulkAllowed && formData.dbEngine !== "sqlite" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={
                      listingDatabases ||
                      (formData.sourceKind === "server" && !formData.serverId)
                    }
                    onClick={() => void handleListDatabases()}
                  >
                    {listingDatabases ? (
                      <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
                    ) : null}
                    <span>{listingDatabases ? "Listing…" : "List databases"}</span>
                  </Button>
                ) : null}
              </div>
              <input
                id="db-name"
                type="text"
                className={inputClass}
                value={formData.sourcePath}
                onChange={(e) => updateField("sourcePath", e.target.value)}
                placeholder={formData.dbEngine === "sqlite" ? "/var/lib/app/data.db" : "app"}
                required={
                  !(
                    bulkAllowed &&
                    formData.dbEngine !== "sqlite" &&
                    bulkDatabaseSelected.length > 0
                  )
                }
                spellCheck={false}
                aria-invalid={Boolean(fieldError("sourcePath"))}
              />
              <FieldError message={fieldError("sourcePath")} />
              {bulkAllowed && formData.dbEngine !== "sqlite" && bulkDatabases ? (
                <div className="mt-2 space-y-2 rounded-md border p-2.5">
                  <BulkItemChecklist
                    items={bulkDatabases}
                    selected={bulkDatabaseSelected}
                    onChange={setBulkDatabaseSelected}
                    coveredBy={databaseCoveredBy}
                    noteFor={databaseListNote}
                    idPrefix="db-list"
                    emptyMessage="No databases found"
                  />
                  <p className="text-xs text-muted-foreground">
                    Check databases to create one backup for each. Leave all
                    unchecked to save the single database named above.
                  </p>
                  {bulkDatabaseSelected.length > 0 ? (
                    <BulkTargetPreview
                      targets={bulkTargets}
                      destinationMissing={!formData.destinationPath.trim()}
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
            {formData.dbEngine !== "sqlite" && (
            <>
            <div className="space-y-1">
              <label className={labelClass} htmlFor="db-user">
                User
              </label>
              <input
                id="db-user"
                type="text"
                className={inputClass}
                value={formData.dbUser}
                onChange={(e) => updateField("dbUser", e.target.value)}
                required
                autoComplete="off"
                aria-invalid={Boolean(fieldError("dbUser"))}
              />
              <FieldError message={fieldError("dbUser")} />
            </div>
            <div className="space-y-1">
              <label className={labelClass} htmlFor="db-password">
                Password
              </label>
              <div className="relative">
                <input
                  id="db-password"
                  type={showDbPassword ? "text" : "password"}
                  className={cn(inputClass, "pr-16")}
                  value={formData.dbPassword}
                  onChange={(e) => updateField("dbPassword", e.target.value)}
                  placeholder={
                    formData.hasDbPassword ? "Leave blank to keep existing" : undefined
                  }
                  autoComplete="new-password"
                />
                <button
                  type="button"
                  className="absolute inset-y-0 right-1 px-2 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  onClick={() => setShowDbPassword((value) => !value)}
                  aria-pressed={showDbPassword}
                >
                  {showDbPassword ? "Hide" : "Show"}
                </button>
              </div>
              {formData.hasDbPassword && (
                <p className="text-xs text-muted-foreground">
                  A password is stored. Leave blank to keep it.
                </p>
              )}
              <FieldError message={fieldError("dbPassword")} />
            </div>
            </>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {formData.dbEngine === "sqlite"
              ? "Copies the SQLite file (sqlite3 .backup when available) and gzips it to .sqlite.gz. Native only."
              : `Dumps a logical .sql.gz via ${
                  formData.dbEngine === "postgres" ? "pg_dump" : "mysqldump"
                }${
                  formData.dbClient === "docker"
                    ? " inside the container"
                    : " on the source host"
                }. Prefer this over Docker volume backups for live databases.`}
          </p>
          {formData.sourceKind === "local" &&
            formData.dbEngine !== "sqlite" &&
            formData.dbClient === "native" && (
              <Alert variant="warning">
                <AlertTriangleIcon className="h-4 w-4" />
                <AlertTitle>The official image has no pg_dump or mysqldump</AlertTitle>
                <AlertDescription>
                  <p>
                    A native dump on this host only works if LazyBackup runs
                    from source or a custom image with the client installed. If
                    the database runs on the same machine, add that machine as
                    a{" "}
                    <Link
                      href="/servers/new"
                      target="_blank"
                      rel="noreferrer"
                      className="underline underline-offset-2"
                    >
                      Server over SSH
                    </Link>{" "}
                    (its LAN IP or 172.17.0.1, not localhost, which is the
                    container) and pick it as the source.
                  </p>
                </AlertDescription>
              </Alert>
            )}
        </FormSection>
      )}

      <FormSection title="Schedule">
        {isCopyMode ? (
          <div className="rounded-md border border-dashed bg-muted/30 p-3 text-sm">
            <p className="font-medium">Runs after every successful run of {copyOf?.name}</p>
            <p className="mt-1 text-xs text-muted-foreground">
              A copy has no cron of its own. Pause it here or resume it later; the
              parent keeps its schedule.
            </p>
          </div>
        ) : (
        <div className="space-y-2">
          <label htmlFor="schedule" className={labelClass}>
            Schedule (cron)
          </label>
          <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
            {cronPresets().map((preset) => {
              const active = formData.schedule.trim() === preset.expression
              return (
                <button
                  key={preset.expression}
                  type="button"
                  className={
                    active
                      ? "min-h-9 rounded-md border border-primary bg-primary/10 px-1 py-1 text-xs font-medium max-sm:tracking-tight sm:min-h-8 sm:px-2.5"
                      : "min-h-9 rounded-md border px-1 py-1 text-xs text-muted-foreground hover:bg-accent max-sm:tracking-tight sm:min-h-8 sm:px-2.5"
                  }
                  onClick={() => updateField("schedule", preset.expression)}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>
          <input
            id="schedule"
            type="text"
            className={inputClass}
            value={formData.schedule}
            onChange={(e) => updateField("schedule", e.target.value)}
            required
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-invalid={cronInvalid}
            aria-describedby={cronInvalid ? "schedule-error" : undefined}
          />
          {cronInvalid ? (
            <p id="schedule-error" className="text-xs text-destructive" role="alert">
              Invalid 5-field cron expression. Use minute hour day-of-month month
              day-of-week, e.g. 0 2 * * *.
            </p>
          ) : (
            scheduleLabel !== formData.schedule.trim() && (
              <p className="text-xs font-medium">{scheduleLabel}</p>
            )
          )}
          <p className="text-xs text-muted-foreground">
            {!formData.enabled ? (
              <>Disabled — this schedule will not run.</>
            ) : cronInvalid ? (
              "No next run — fix the schedule above."
            ) : nextRunPreview ? (
              <>
                Next run: {nextRunPreview}{" "}
                <span>
                  ({scheduleTimeZone} —{" "}
                  <Link href="/settings?tab=general" className="underline underline-offset-2">
                    change
                  </Link>
                  )
                </span>
              </>
            ) : (
              "Calculating next run…"
            )}
          </p>
          <p className="text-xs text-muted-foreground">
            Example: 0 2 * * * (daily at 02:00). Pick a chip or type a 5-field cron.
          </p>
        </div>
        )}

        <div className="flex items-start">
          <input
            id="enabled"
            type="checkbox"
            className={checkClass}
            checked={formData.enabled}
            onChange={(e) => updateField("enabled", e.target.checked)}
          />
          <label htmlFor="enabled" className="ml-2.5 block min-w-0 text-sm font-medium">
            Enable this backup
          </label>
        </div>
      </FormSection>

      {(showExcludePatterns || showCommands) && (
      <FormSection
        title={
          !showCommands
            ? "Exclusions"
            : showExcludePatterns
              ? "Exclusions and commands"
              : "Commands"
        }
        description="Optional. One per line."
      >
        {showExcludePatterns && (
          <div className="space-y-2">
            <label htmlFor="excludePatterns" className={labelClass}>
              Exclude patterns
            </label>
            <textarea
              id="excludePatterns"
              className={textareaClassName}
              value={formData.excludePatterns}
              onChange={(e) => updateField("excludePatterns", e.target.value)}
              rows={2}
              placeholder={"*.log\nnode_modules/\n.tmp"}
              spellCheck={false}
              aria-invalid={Boolean(fieldError("excludePatterns"))}
            />
            <p className="text-xs text-muted-foreground">
              rsync rules: <code>cache</code> matches at any depth, <code>/cache</code> only at the
              top of the source, <code>cache/</code> only folders. <code>./cache</code> matches
              nothing.
            </p>
            <FieldError message={fieldError("excludePatterns")} />
          </div>
        )}

        {showCommands && (
          <div className="space-y-2">
            <label htmlFor="preBackupCommands" className={labelClass}>
              Pre-backup commands
            </label>
            <textarea
              id="preBackupCommands"
              className={textareaClassName}
              value={formData.preBackupCommands}
              onChange={(e) => updateField("preBackupCommands", e.target.value)}
              rows={2}
              placeholder={
                formData.sourceKind === "local"
                  ? "Commands run on this host before transfer"
                  : "Commands run on the source server before transfer"
              }
              spellCheck={false}
              aria-invalid={Boolean(fieldError("preBackupCommands"))}
            />
            <p className="text-xs text-muted-foreground">
              If a command exits with a code other than 0, the run fails before
              anything is transferred and no recovery point is created. The
              remaining commands still run so cleanup steps can complete.
            </p>
            <FieldError message={fieldError("preBackupCommands")} />
          </div>
        )}

        {showCommands && (
          <div className="space-y-2">
            <label htmlFor="postBackupCommands" className={labelClass}>
              Post-backup commands
            </label>
            <textarea
              id="postBackupCommands"
              className={textareaClassName}
              value={formData.postBackupCommands}
              onChange={(e) => updateField("postBackupCommands", e.target.value)}
              rows={2}
              placeholder={
                formData.sourceKind === "local"
                  ? "Commands run on this host after a successful run"
                  : "Commands run on the source server after a successful run"
              }
              spellCheck={false}
              aria-invalid={Boolean(fieldError("postBackupCommands"))}
            />
            <p className="text-xs text-muted-foreground">
              Runs on the same host once the artifact landed and retention finished. A
              non-zero exit is logged (<code>Post-backup command failed …</code>) but
              never fails the backup.
            </p>
            <FieldError message={fieldError("postBackupCommands")} />
          </div>
        )}

        {showCommands && (
          <div className="space-y-2">
            <label htmlFor="onFailureCommands" className={labelClass}>
              On-failure commands
            </label>
            <textarea
              id="onFailureCommands"
              className={textareaClassName}
              value={formData.onFailureCommands}
              onChange={(e) => updateField("onFailureCommands", e.target.value)}
              rows={2}
              placeholder={
                formData.sourceKind === "local"
                  ? "Commands run on this host when a run fails"
                  : "Commands run on the source server when a run fails"
              }
              spellCheck={false}
              aria-invalid={Boolean(fieldError("onFailureCommands"))}
            />
            <p className="text-xs text-muted-foreground">
              Runs on the same host when a run fails or hits its time limit. If you cancel
              a run, they still run with <code>LB_STATUS=cancelled</code> when the
              pre-backup commands had already started (to undo them). Output goes to the
              failed run&apos;s log.
            </p>
            <FieldError message={fieldError("onFailureCommands")} />
          </div>
        )}

        {showCommands && (
          <p className="text-xs text-muted-foreground">
            Post-backup and on-failure commands get{" "}
            <code>LB_BACKUP_ID LB_BACKUP_NAME LB_HISTORY_ID LB_ARTIFACT</code>,{" "}
            <code>LB_STATUS</code> (success, failed or cancelled) and <code>LB_ERROR</code>{" "}
            (empty, or a one-line failure).
          </p>
        )}
      </FormSection>
      )}

      {showStopContainers && (
        <StopContainersSection
          sourceType={formData.sourceType === "docker_volume" ? "docker_volume" : "path"}
          stopContainers={formData.stopContainers}
          stopVolumeContainers={formData.stopVolumeContainers}
          onStopContainersChange={(next) => {
            // Keep the list open after the last one is unchecked.
            setStopContainersListedFor(stopContainersHost)
            updateField("stopContainers", next)
          }}
          showContainers={showStopContainersList}
          onShowContainers={() => setStopContainersListedFor(stopContainersHost)}
          onStopVolumeContainersChange={(next) =>
            updateField("stopVolumeContainers", next)
          }
          containers={stopPathContainersQuery.data ?? []}
          containersLoading={stopPathContainersQuery.isLoading}
          containersError={
            stopPathContainersQuery.error instanceof Error
              ? stopPathContainersQuery.error.message
              : null
          }
          volumeContainers={stopVolumeContainersQuery.data ?? []}
          volumeContainersLoading={stopVolumeContainersQuery.isLoading}
          volumeContainersError={
            stopVolumeContainersQuery.error instanceof Error
              ? stopVolumeContainersQuery.error.message
              : null
          }
          volumeName={formData.sourcePath}
        />
      )}

      {formData.sourceType === "lazybackup_instance" && (
      <FormSection title="Archive protection">
          <div className="space-y-2">
            <label htmlFor="instanceBackupPassphrase" className={labelClass}>
              Archive passphrase{" "}
              {instanceDestinationNeedsPassphrase ? "(required for this destination)" : "(optional)"}
            </label>
            <div className="relative">
              <input
                id="instanceBackupPassphrase"
                type={showPassphrase ? "text" : "password"}
                className={cn(inputClass, "pr-16")}
                value={formData.instanceBackupPassphrase}
                onChange={(e) => updateField("instanceBackupPassphrase", e.target.value)}
                placeholder={
                  formData.hasInstanceBackupPassphrase
                    ? "Leave blank to keep existing passphrase"
                    : "age passphrase wrap for the archive"
                }
                autoComplete="new-password"
                aria-invalid={Boolean(
                  fieldError("instanceBackupPassphrase") ||
                    instancePassphraseMissing ||
                    passphraseMismatch
                )}
                aria-describedby={
                  instancePassphraseMissing || passphraseMismatch
                    ? "instance-passphrase-error"
                    : undefined
                }
              />
              <button
                type="button"
                className="absolute inset-y-0 right-1 px-2 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                onClick={() => setShowPassphrase((value) => !value)}
                aria-pressed={showPassphrase}
              >
                {showPassphrase ? "Hide" : "Show"}
              </button>
            </div>
            <FieldError
              id="instance-passphrase-error"
              message={
                fieldError("instanceBackupPassphrase") ||
                (instancePassphraseMissing
                  ? "Required for non-local instance backups."
                  : undefined)
              }
            />
            {(!formData.hasInstanceBackupPassphrase || formData.instanceBackupPassphrase) && (
              <div className="space-y-1">
                <label
                  htmlFor="instanceBackupPassphraseConfirm"
                  className={labelClass}
                >
                  Confirm passphrase
                </label>
                <input
                  id="instanceBackupPassphraseConfirm"
                  type={showPassphrase ? "text" : "password"}
                  className={inputClass}
                  value={passphraseConfirm}
                  onChange={(e) => setPassphraseConfirm(e.target.value)}
                  placeholder="Repeat the passphrase"
                  autoComplete="new-password"
                  aria-invalid={passphraseMismatch}
                  aria-describedby={
                    passphraseMismatch ? "instance-passphrase-confirm-error" : undefined
                  }
                />
                <FieldError
                  id="instance-passphrase-confirm-error"
                  message={passphraseMismatch ? "Passphrases do not match." : undefined}
                />
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Wraps the tarball with age passphrase encryption (not your instance age
              keys). There is no recovery if this passphrase is lost — store it in a
              password manager.
            </p>
          </div>
      </FormSection>
      )}

      <FormSection title="Storage">
        {formData.sourceType !== "lazybackup_instance" && (
        <div className="space-y-1">
          <div className="flex items-start">
            <input
              id="enableEncryption"
              type="checkbox"
              className={checkClass}
              checked={formData.enableEncryption || encryptionForcedOn}
              disabled={encryptionForcedOn}
              onChange={(e) => updateField("enableEncryption", e.target.checked)}
            />
            <label htmlFor="enableEncryption" className="ml-2.5 block min-w-0 text-sm font-medium">
              Encrypt before storing (age)
              <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
                Destination only sees ciphertext. Always on for Bro destinations. Path
                backups become a single <code>.tar.gz.age</code> archive.
              </span>
            </label>
          </div>
          {encryptionNeedsKey && (
            <p className="pl-6.5 text-xs text-destructive" role="alert">
              {CREATE_ENCRYPTION_KEY_FIRST}.{" "}
              <Link href="/settings?tab=encryption" className="underline underline-offset-2">
                Settings → Encryption
              </Link>
              .
              {formData.destinationKind === "peer" ? ` ${FRIEND_ENCRYPTION_NOTE}` : null}
            </p>
          )}
        </div>
        )}

        <div className="space-y-1">
          <div className="flex items-start">
            <input
              id="enableDedup"
              type="checkbox"
              className={checkClass}
              checked={formData.enableDedup && !dedupUnsupportedReason}
              disabled={Boolean(dedupUnsupportedReason)}
              onChange={(e) => updateField("enableDedup", e.target.checked)}
            />
            <label htmlFor="enableDedup" className="ml-2.5 block min-w-0 text-sm font-medium">
              Deduplicate storage
              <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
                {dedupUnsupportedReason ? (
                  dedupUnsupportedReason
                ) : (
                  <>
                    Stores only the blocks that changed between runs in{" "}
                    <code>.lazybackup-chunks/</code>. You can still open, download and
                    restore single files here with <strong>Browse files</strong>, but
                    on the destination disk you will see data blocks, not your folders.
                  </>
                )}
              </span>
            </label>
          </div>
          {formData.sourceType === "path" &&
            (formData.destinationKind === "local" ||
              formData.destinationKind === "server") && (
              <p className="pl-6.5 text-xs text-muted-foreground">
                For folders on local or SSH destinations the standard mirror
                (hard-linked versions) is usually better: your folders stay as
                normal files on the disk, and unchanged files are stored once.
              </p>
            )}
        </div>

        {formData.sourceType === "path" &&
          formData.sourceKind !== "s3" &&
          formData.destinationKind !== "s3" &&
          !formData.enableEncryption &&
          !formData.enableDedup && (
        <div className="flex items-start">
          <input
            id="deleteExtraneous"
            type="checkbox"
            className={checkClass}
            checked={formData.deleteExtraneous}
            onChange={(e) => updateField("deleteExtraneous", e.target.checked)}
          />
          <label htmlFor="deleteExtraneous" className="ml-2.5 block min-w-0 text-sm font-medium">
            Remove files at destination that were deleted at source
            <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
              Passes rsync <code>--delete</code> so the destination mirrors the source.
              Excluded paths are not deleted. Ticking it turns versioning off; with
              versioning on it has no effect (each run is a new folder).
            </span>
          </label>
        </div>
        )}

        {formData.deleteExtraneous && !versioningOn && (
          <p className="pl-6.5 text-xs text-muted-foreground">
            Older backups of this configuration in the same folder (timestamped versions,
            deduplicated storage, archives) are kept. Delete them by hand when you no longer
            need them.
          </p>
        )}

        {preserveMetadataAvailable && (
          <div className="flex items-start">
            <input
              id="preserveMetadata"
              type="checkbox"
              className={checkClass}
              checked={formData.preserveMetadata}
              onChange={(e) => updateField("preserveMetadata", e.target.checked)}
            />
            <label htmlFor="preserveMetadata" className="ml-2.5 block min-w-0 text-sm font-medium">
              Keep ACLs, extended attributes, hard links and sparse files
              <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
                Adds rsync <code>-H -A -X -S --numeric-ids</code>. Preserving owners and
                ACLs may require root on the destination. Runs fail instead of degrading
                if rsync on either end lacks ACL or xattr support.
              </span>
            </label>
          </div>
        )}

        {(isCopyMode ||
          formData.sourceType === "path" ||
          formData.sourceType === "docker_volume" ||
          formData.sourceType === "database") && (
          <div className="flex items-start">
            <input
              id="allowEmptySource"
              type="checkbox"
              className={checkClass}
              checked={formData.allowEmptySource}
              onChange={(e) => updateField("allowEmptySource", e.target.checked)}
            />
            <label htmlFor="allowEmptySource" className="ml-2.5 block min-w-0 text-sm font-medium">
              {formData.sourceType === "database" ? "Allow empty database" : "Allow empty source"}
              <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
                {formData.sourceType === "database"
                  ? "If the database has no tables but earlier runs did, the run fails and keeps your backups as they are. This usually means the wrong or an empty database. Turn this on only if the database can really be empty."
                  : "If the source has no files but earlier runs did, the run fails and keeps your backups as they are. This usually means a disk is not mounted. Turn this on only if the source can really be empty."}
              </span>
            </label>
          </div>
        )}
      </FormSection>

      <FormSection title="Versions and cleanup">
        <div className="flex items-start">
          <input
            id="enableVersioning"
            type="checkbox"
            className={checkClass}
            checked={versioningOn}
            disabled={formData.destinationKind === "peer"}
            onChange={(e) => {
              const checked = e.target.checked
              versioningTouched.current = true
              setFormData((prev) => ({
                ...prev,
                enableVersioning: checked,
                enableFileRetention: checked ? false : prev.enableFileRetention,
                deleteExtraneous: checked ? false : prev.deleteExtraneous,
              }))
            }}
          />
          <label htmlFor="enableVersioning" className="ml-2.5 block min-w-0 text-sm font-medium">
            Enable versioning (timestamped subfolders)
            {formData.destinationKind === "peer" ? (
              <span className="block mt-0.5 text-xs font-normal text-muted-foreground">
                On for friend backups — each run gets its own folder, so older
                history stays restorable.
              </span>
            ) : null}
          </label>
        </div>
        {versioningOn && (
          <p className="pl-6.5 text-xs text-muted-foreground">
            {versioningCostHint({
              sourceType: formData.sourceType,
              sourceKind: formData.sourceKind,
              destinationKind: formData.destinationKind,
              enableDedup: formData.enableDedup,
              enableEncryption: formData.enableEncryption || encryptionForcedOn,
            })}
          </p>
        )}
        {!versioningOn && (
          <Alert variant="warning">
            <AlertTriangleIcon className="h-4 w-4" />
            <AlertTitle>Versioning is off</AlertTitle>
            <AlertDescription>{VERSIONING_OFF_WARNING}</AlertDescription>
          </Alert>
        )}

        {versioningOn && (
          <div className="space-y-3 pl-6.5">
            <div className="space-y-2">
              <p className="text-sm font-medium">Version retention</p>
              <label
                htmlFor="versionRetentionMode-count"
                className="flex items-start gap-2.5 text-sm"
              >
                <input
                  id="versionRetentionMode-count"
                  type="radio"
                  name="versionRetentionMode"
                  className={checkClass}
                  checked={formData.versionRetentionMode === "count"}
                  onChange={() => updateField("versionRetentionMode", "count")}
                />
                Keep last N versions
              </label>
              <label
                htmlFor="versionRetentionMode-gfs"
                className="flex items-start gap-2.5 text-sm"
              >
                <input
                  id="versionRetentionMode-gfs"
                  type="radio"
                  name="versionRetentionMode"
                  className={checkClass}
                  checked={formData.versionRetentionMode === "gfs"}
                  onChange={() => updateField("versionRetentionMode", "gfs")}
                />
                {GFS_RETENTION_PRESET.label}
              </label>
            </div>

            {formData.versionRetentionMode === "count" ? (
              <div className="space-y-2">
                <label htmlFor="versionsToKeep" className={labelClass}>
                  Versions to keep
                </label>
                <input
                  id="versionsToKeep"
                  type="number"
                  min={1}
                  max={100}
                  className={cn(inputClass, "w-32")}
                  value={numberInputs.versionsToKeep}
                  onChange={(e) => handleNumberInput("versionsToKeep", e.target.value)}
                  onBlur={() => commitNumberInput("versionsToKeep", 1, 100)}
                  aria-invalid={Boolean(fieldError("versionsToKeep"))}
                />
                <FieldError message={fieldError("versionsToKeep")} />
                <p className="text-xs text-muted-foreground">
                  Keeps the newest N timestamped copies; older versions are deleted after a
                  successful run.
                </p>
                {formData.destinationKind === "peer" && (
                  <div className="space-y-2 pt-1">
                    <p className="text-xs font-medium">Keep restore points for</p>
                    <div className="flex flex-wrap gap-2">
                      {retentionPresetOptions.map((preset) => (
                        <Button
                          key={preset.label}
                          type="button"
                          size="sm"
                          variant={
                            matchedRetentionPreset?.label === preset.label ? "default" : "outline"
                          }
                          aria-pressed={matchedRetentionPreset?.label === preset.label}
                          disabled={preset.versions === null}
                          onClick={() => {
                            if (preset.versions === null) return
                            setNumberInputs((prev) => ({
                              ...prev,
                              versionsToKeep: String(preset.versions),
                            }))
                            updateField("versionsToKeep", preset.versions)
                          }}
                        >
                          {preset.label}
                        </Button>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {retentionPresetOptions[0]?.versions === null
                        ? "Enter a valid schedule to size restore points."
                        : `Keeps about ${formData.versionsToKeep} restore points (≈ ${
                            matchedRetentionPreset?.label ?? "a custom window"
                          })`}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="grid grid-cols-3 gap-3 sm:max-w-sm">
                  <div className="space-y-1.5">
                    <label htmlFor="gfsKeepDaily" className={labelClass}>
                      Daily
                    </label>
                    <input
                      id="gfsKeepDaily"
                      type="number"
                      min={0}
                      max={1000}
                      className={inputClass}
                      value={numberInputs.gfsKeepDaily}
                      onChange={(e) => handleNumberInput("gfsKeepDaily", e.target.value)}
                      onBlur={() => commitNumberInput("gfsKeepDaily", 0, 1000)}
                      aria-invalid={Boolean(fieldError("gfsKeepDaily"))}
                    />
                    <FieldError message={fieldError("gfsKeepDaily")} />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="gfsKeepWeekly" className={labelClass}>
                      Weekly
                    </label>
                    <input
                      id="gfsKeepWeekly"
                      type="number"
                      min={0}
                      max={1000}
                      className={inputClass}
                      value={numberInputs.gfsKeepWeekly}
                      onChange={(e) => handleNumberInput("gfsKeepWeekly", e.target.value)}
                      onBlur={() => commitNumberInput("gfsKeepWeekly", 0, 1000)}
                      aria-invalid={Boolean(fieldError("gfsKeepWeekly"))}
                    />
                    <FieldError message={fieldError("gfsKeepWeekly")} />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="gfsKeepMonthly" className={labelClass}>
                      Monthly
                    </label>
                    <input
                      id="gfsKeepMonthly"
                      type="number"
                      min={0}
                      max={1000}
                      className={inputClass}
                      value={numberInputs.gfsKeepMonthly}
                      onChange={(e) => handleNumberInput("gfsKeepMonthly", e.target.value)}
                      onBlur={() => commitNumberInput("gfsKeepMonthly", 0, 1000)}
                      aria-invalid={Boolean(fieldError("gfsKeepMonthly"))}
                    />
                    <FieldError message={fieldError("gfsKeepMonthly")} />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  Keeps up to ~{estimateGfsKeep(gfsPolicy)} restore points: the newest copy in
                  each daily, weekly and monthly slot ({describeGfsRetention(gfsPolicy)}). A
                  period without a run does not use a slot; set 0 to skip a tier.
                </p>
              </div>
            )}
          </div>
        )}

        <div className="space-y-1">
          <div className="flex items-start">
            <input
              id="enableFileRetention"
              type="checkbox"
              className={checkClass}
              checked={formData.enableFileRetention}
              disabled={versioningOn}
              onChange={(e) => updateField("enableFileRetention", e.target.checked)}
              aria-invalid={Boolean(fieldError("enableFileRetention"))}
            />
            <label htmlFor="enableFileRetention" className="ml-2.5 block min-w-0 text-sm font-medium">
              Enable file retention (age-based cleanup)
            </label>
          </div>
          {versioningOn && (
            <p className="pl-6.5 text-xs text-muted-foreground">
              Not available while versioning is on — versioning already prunes old
              timestamped folders.
            </p>
          )}
          <FieldError message={fieldError("enableFileRetention")} />
        </div>

        {formData.enableFileRetention && !versioningOn && (
          <div className="space-y-4 sm:pl-6.5">
            <Alert variant="destructive">
              <AlertTriangleIcon className="h-4 w-4" />
              <AlertTitle>Destructive cleanup</AlertTitle>
              <AlertDescription>
                Old top-level files in the destination may be deleted after each successful run.
              </AlertDescription>
            </Alert>
            <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3">
              <div className="space-y-1">
                <label htmlFor="retentionMaxAge" className={labelClass}>
                  Max age
                </label>
                <input
                  id="retentionMaxAge"
                  type="number"
                  min={1}
                  max={3650}
                  className={inputClass}
                  value={numberInputs.retentionMaxAge}
                  onChange={(e) => handleNumberInput("retentionMaxAge", e.target.value)}
                  onBlur={() => commitNumberInput("retentionMaxAge", 1, 3650)}
                  aria-invalid={Boolean(fieldError("retentionMaxAge"))}
                />
                <FieldError message={fieldError("retentionMaxAge")} />
              </div>
              <div className="space-y-1">
                <label htmlFor="retentionMaxAgeUnit" className={labelClass}>
                  Unit
                </label>
                <NativeSelect
                  id="retentionMaxAgeUnit"
                  value={formData.retentionMaxAgeUnit}
                  onChange={(e) =>
                    updateField("retentionMaxAgeUnit", e.target.value as "days" | "months")
                  }
                >
                  <option value="days">Days</option>
                  <option value="months">Months</option>
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <label htmlFor="retentionMinKeep" className={labelClass}>
                  Min keep
                </label>
                <input
                  id="retentionMinKeep"
                  type="number"
                  min={1}
                  max={10000}
                  className={inputClass}
                  value={numberInputs.retentionMinKeep}
                  onChange={(e) => handleNumberInput("retentionMinKeep", e.target.value)}
                  onBlur={() => commitNumberInput("retentionMinKeep", 1, 10000)}
                  aria-invalid={Boolean(fieldError("retentionMinKeep"))}
                />
                <FieldError message={fieldError("retentionMinKeep")} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              After a successful run, deletes backup archives older than max age (up to
              3650), but never the newest N set in min keep, even if they are older.
            </p>
          </div>
        )}

        {mode === "edit" && excludeBackupId && (
          <div className="space-y-1.5">
            <RetentionPreviewButton
              backupId={excludeBackupId}
              label="Preview what retention would delete"
              overrides={{
                enableVersioning: versioningOn,
                versionsToKeep: formData.versionsToKeep,
                versionRetentionMode: formData.versionRetentionMode,
                gfsKeepDaily: formData.gfsKeepDaily,
                gfsKeepWeekly: formData.gfsKeepWeekly,
                gfsKeepMonthly: formData.gfsKeepMonthly,
                enableFileRetention: formData.enableFileRetention,
                retentionMaxAge: formData.retentionMaxAge,
                retentionMaxAgeUnit: formData.retentionMaxAgeUnit,
                retentionMinKeep: formData.retentionMinKeep,
              }}
            />
            <p className="text-xs text-muted-foreground">
              Lists the saved destination and shows the keep/delete split for these values.
              Reads only — nothing is deleted.
            </p>
          </div>
        )}
      </FormSection>

      <FormSection title="Limits">
        <div className="grid gap-4 sm:grid-cols-2 sm:gap-6">
        <div className="space-y-1.5">
          <label htmlFor="bandwidthLimit" className={labelClass}>
            Bandwidth limit
          </label>
          <div className="flex items-center gap-2">
            <input
              id="bandwidthLimit"
              type="number"
              min={0}
              max={9765}
              step="0.1"
              className={cn(inputClass, "w-32")}
              placeholder="Unlimited"
              value={formData.bandwidthLimitMbps}
              onChange={(e) => updateField("bandwidthLimitMbps", e.target.value)}
              onBlur={() => {
                const raw = formDataRef.current.bandwidthLimitMbps
                if (raw.trim() && Number(raw) <= 0) {
                  updateField("bandwidthLimitMbps", "")
                }
              }}
              aria-invalid={Boolean(fieldError("bandwidthLimitKbps"))}
            />
            <span className="text-sm text-muted-foreground">MB/s</span>
          </div>
          <FieldError message={fieldError("bandwidthLimitKbps")} />
          <p className="text-xs text-muted-foreground">
            Optional. Caps this backup&apos;s transfers (rsync, S3 and Bro uploads) so it
            does not saturate your connection. Decimals are fine (e.g. 2.5). Leave empty
            for unlimited.
          </p>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="runTimeoutMinutes" className={labelClass}>
            Run time limit
          </label>
          <div className="flex items-center gap-2">
            <input
              id="runTimeoutMinutes"
              type="number"
              min={1}
              max={10080}
              step="1"
              className={cn(inputClass, "w-32")}
              placeholder="No limit"
              value={formData.runTimeoutMinutes}
              onChange={(e) => updateField("runTimeoutMinutes", e.target.value)}
              aria-invalid={Boolean(fieldError("runTimeoutMinutes"))}
            />
            <span className="text-sm text-muted-foreground">minutes</span>
          </div>
          <FieldError message={fieldError("runTimeoutMinutes")} />
          <p className="text-xs text-muted-foreground">
            Optional. Stops a run that takes longer than this (1–10080 minutes) and marks
            it failed with a time-limit message. Leave empty so a hung transfer keeps
            retrying until SSH keepalives give up (about 3 minutes of silence).
          </p>
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <label htmlFor="successPingUrl" className={labelClass}>
            Success ping URL <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <input
            id="successPingUrl"
            type="text"
            className={inputClass}
            placeholder="https://hc-ping.com/your-uuid"
            value={formData.successPingUrl}
            onChange={(e) => updateField("successPingUrl", e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            aria-invalid={Boolean(fieldError("successPingUrl"))}
          />
          <FieldError message={fieldError("successPingUrl")} />
          <p className="text-xs text-muted-foreground">
            Optional extra ping sent after this backup succeeds, as well as the global
            success ping. Uses GET with tags. Leave empty for none.
          </p>
        </div>
        </div>
      </FormSection>

        {formData.sourceType !== "lazybackup_instance" &&
          formData.destinationKind !== "peer" && (
        <FormSection
          title="Restore test"
          description="Optionally restore the latest successful run into a disposable target on a schedule and check that it actually loads. Never writes to the source, destination, database or volume."
        >
          <div className="grid gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
            <div className="space-y-1">
              <label htmlFor="restoreTestIntervalDays" className={labelClass}>
                Every
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="restoreTestIntervalDays"
                  type="number"
                  min={0}
                  max={365}
                  step="1"
                  className={cn(inputClass, "w-24")}
                  placeholder="Off"
                  value={formData.restoreTestIntervalDays}
                  onChange={(e) => updateField("restoreTestIntervalDays", e.target.value)}
                  aria-invalid={Boolean(fieldError("restoreTestIntervalDays"))}
                />
                <span className="text-sm text-muted-foreground">days</span>
              </div>
              <FieldError message={fieldError("restoreTestIntervalDays")} />
              <p className="text-xs text-muted-foreground">Empty or 0 = off.</p>
            </div>
            <div className="space-y-1">
              <label htmlFor="restoreTestImage" className={labelClass}>
                Restore test image <span className="font-normal text-muted-foreground">(optional)</span>
              </label>
              <input
                id="restoreTestImage"
                type="text"
                className={inputClass}
                placeholder="e.g. postgis/postgis:16-3.4"
                value={formData.restoreTestImage}
                onChange={(e) => updateField("restoreTestImage", e.target.value)}
                spellCheck={false}
                autoCapitalize="off"
                aria-invalid={Boolean(fieldError("restoreTestImage"))}
              />
              <FieldError message={fieldError("restoreTestImage")} />
              <p className="text-xs text-muted-foreground">
                Database dumps load into a disposable Docker container. By default the
                source container image or the version in the dump header is used; set an
                image here for extensions (PostGIS, pgvector) or a MariaDB/MySQL variant.
              </p>
            </div>
          </div>
        </FormSection>
        )}

      <div className="sticky bottom-0 z-10 -mx-4 -mb-4 flex gap-2 rounded-b-lg border-t bg-card px-4 py-3 max-sm:*:flex-1 sm:-mx-6 sm:-mb-6 sm:justify-end sm:px-6">
        <Button type="button" variant="outline" asChild>
          <Link href={mode === "edit" && excludeBackupId ? `/backups/${excludeBackupId}` : "/backups"}>
            Cancel
          </Link>
        </Button>
        <LoadingButton
          type="submit"
          isLoading={submitting}
          disabled={Boolean(destinationConflict) || peerNeedsEncryptionKey}
        >
          {mode === "create" ? "Create backup" : "Save changes"}
        </LoadingButton>
      </div>
    </form>
  )
}

/**
 * Prefill "Add copy": no source/schedule, destination picked by the user.
 * The parent name defaults the copy name; retention/encryption are inherited.
 */
export function defaultLinkedCopyFormData(parent: Backup): BackupFormData {
  return {
    ...defaultCreateFormData(),
    name: `${parent.name} copy`,
    sourceKind: "local",
    serverId: "",
    sourceType: "path",
    sourcePath: "",
    destinationKind: "local",
    destinationServerId: "",
    destinationS3ProfileId: "",
    destinationPeerId: "",
    destinationPath: "",
    schedule: LINKED_COPY_SCHEDULE,
    enabled: true,
    enableEncryption: Boolean(parent.enableEncryption),
    enableDedup: false,
    deleteExtraneous: false,
    preserveMetadata: false,
    allowEmptySource: false,
    stopContainers: [],
    stopVolumeContainers: false,
    bandwidthLimitMbps: formatBandwidthLimitInput(parent.bandwidthLimitKbps),
    runTimeoutMinutes:
      parent.runTimeoutMinutes != null ? String(parent.runTimeoutMinutes) : "",
    restoreTestIntervalDays:
      parent.restoreTestIntervalDays != null
        ? String(parent.restoreTestIntervalDays)
        : "",
    restoreTestImage: parent.restoreTestImage || "",
    successPingUrl: parent.successPingUrl || "",
    enableVersioning: Boolean(parent.enableVersioning),
    versionsToKeep: parent.versionsToKeep ?? 5,
    versionRetentionMode: parent.versionRetentionMode === "gfs" ? "gfs" : "count",
    gfsKeepDaily: parent.gfsKeepDaily ?? DEFAULT_GFS_RETENTION.keepDaily,
    gfsKeepWeekly: parent.gfsKeepWeekly ?? DEFAULT_GFS_RETENTION.keepWeekly,
    gfsKeepMonthly: parent.gfsKeepMonthly ?? DEFAULT_GFS_RETENTION.keepMonthly,
    enableFileRetention: Boolean(parent.enableFileRetention),
    retentionMaxAge: parent.retentionMaxAge ?? 30,
    retentionMaxAgeUnit: parent.retentionMaxAgeUnit || "days",
    retentionMinKeep: parent.retentionMinKeep ?? 5,
  }
}

export function defaultCreateFormData(prefillServerId?: string): BackupFormData {
  const destinationKind: EndpointKind = "local"
  return {
    name: "",
    sourceKind: "server",
    serverId: prefillServerId || "",
    sourceS3ProfileId: "",
    sourceGitRepoId: "",
    destinationKind,
    destinationServerId: "",
    destinationS3ProfileId: "",
    destinationPeerId: "",
    sourceType: "path",
    sourcePath: "",
    destinationPath: "",
    schedule: "0 2 * * *",
    excludePatterns: "",
    includePaths: "",
    preBackupCommands: "",
    postBackupCommands: "",
    onFailureCommands: "",
    dbEngine: "postgres",
    dbClient: "native",
    dbContainer: "",
    dbHost: "127.0.0.1",
    dbPort: "",
    dbUser: "",
    dbPassword: "",
    instanceBackupPassphrase: "",
    enabled: true,
    enableEncryption: false,
    enableDedup: false,
    deleteExtraneous: false,
    preserveMetadata: false,
    allowEmptySource: false,
    stopContainers: [],
    stopVolumeContainers: false,
    bandwidthLimitMbps: "",
    runTimeoutMinutes: "",
    restoreTestIntervalDays: "",
    restoreTestImage: "",
    successPingUrl: "",
    enableVersioning: defaultEnableVersioning({ destinationKind }),
    versionsToKeep: 7,
    versionRetentionMode: "count",
    gfsKeepDaily: DEFAULT_GFS_RETENTION.keepDaily,
    gfsKeepWeekly: DEFAULT_GFS_RETENTION.keepWeekly,
    gfsKeepMonthly: DEFAULT_GFS_RETENTION.keepMonthly,
    enableFileRetention: false,
    retentionMaxAge: 30,
    retentionMaxAgeUnit: "days",
    retentionMinKeep: 5,
  }
}

export function defaultInstanceBackupFormData(): BackupFormData {
  return {
    ...defaultCreateFormData(),
    name: "LazyBackup instance",
    sourceKind: "local",
    serverId: "",
    sourceType: "lazybackup_instance",
    sourcePath: "lazybackup-instance",
    destinationPath: "/backups/_lazybackup",
    enableEncryption: false,
  }
}

/** Fill `enableDedup` with the new-backup default for this source/destination. */
function withDefaultDedup(data: BackupFormData): BackupFormData {
  return { ...data, enableDedup: defaultEnableDedup(data) }
}

export function defaultGitBackupFormData(gitRepoId: string): BackupFormData {
  return withDefaultDedup({
    ...defaultCreateFormData(),
    sourceKind: "git",
    sourceType: "git_repo",
    sourceGitRepoId: gitRepoId,
    sourcePath: "git-mirror",
    // Left empty so the repo-based unique suggestion runs on the create page.
    destinationPath: "",
  })
}

/**
 * One-click "Back up to my friend": local source → paired Bro Space friend.
 * Encryption and versioning are forced on (age is required; versioning keeps
 * older peer runs restorable instead of overwriting the only copy).
 */
export function defaultPeerBackupFormData(
  peerId = "",
  friendName?: string
): BackupFormData {
  const name = friendName?.trim() ? `Backup to ${friendName.trim()}` : "Backup to a friend"
  return withDefaultDedup({
    ...defaultCreateFormData(),
    name,
    sourceKind: "local",
    serverId: "",
    sourceType: "path",
    sourcePath: "",
    destinationKind: "peer",
    destinationPeerId: peerId,
    destinationPath: slugifyName(name),
    enableEncryption: true,
    enableVersioning: true,
    enableFileRetention: false,
  })
}

/** Starter recipes for empty-state deep links (`?recipe=`). */
export const BACKUP_RECIPE_IDS = [
  "server-path-local",
  "volume-local",
  "database-local",
  "path-s3",
  "bro-peer",
  "instance",
] as const

export type BackupRecipeId = (typeof BACKUP_RECIPE_IDS)[number]

export function isBackupRecipeId(value: string | null | undefined): value is BackupRecipeId {
  return BACKUP_RECIPE_IDS.includes(value as BackupRecipeId)
}

export function recipeFormData(recipe: BackupRecipeId): BackupFormData {
  const data = withDefaultDedup(recipeBaseFormData(recipe))
  return {
    ...data,
    enableVersioning: defaultEnableVersioning({
      destinationKind: data.destinationKind,
      enableFileRetention: data.enableFileRetention,
      deleteExtraneous: data.deleteExtraneous,
    }),
  }
}

function recipeBaseFormData(recipe: BackupRecipeId): BackupFormData {
  switch (recipe) {
    case "server-path-local":
      return {
        ...defaultCreateFormData(),
        name: "Server path",
        sourceKind: "server",
        sourceType: "path",
        sourcePath: "",
        destinationKind: "local",
        destinationPath: "/backups",
        schedule: "0 2 * * *",
      }
    case "volume-local":
      return {
        ...defaultCreateFormData(),
        name: "Docker volume",
        sourceKind: "server",
        sourceType: "docker_volume",
        sourcePath: "",
        destinationKind: "local",
        destinationPath: "/backups",
        schedule: "0 2 * * *",
      }
    case "database-local":
      return {
        ...defaultCreateFormData(),
        name: "Database dump",
        sourceKind: "server",
        serverId: "",
        sourceType: "database",
        sourcePath: "",
        destinationKind: "local",
        destinationPath: "/backups/databases",
        dbEngine: "postgres",
        dbClient: "docker",
        dbHost: "127.0.0.1",
        schedule: "0 2 * * *",
      }
    case "path-s3":
      return {
        ...defaultCreateFormData(),
        name: "Path to S3",
        sourceKind: "local",
        serverId: "",
        sourceType: "path",
        sourcePath: "",
        destinationKind: "s3",
        destinationPath: "backups/",
        schedule: "0 3 * * *",
      }
    case "bro-peer":
      return defaultPeerBackupFormData()
    case "instance":
      return defaultInstanceBackupFormData()
  }
}
