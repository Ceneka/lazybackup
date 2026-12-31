/** Opt-in API token capabilities (session / unlocked always have all). */
export const API_TOKEN_PERMISSIONS = ['remote_exec', 'read_only', 'authorize_keys'] as const

export type ApiTokenPermission = (typeof API_TOKEN_PERMISSIONS)[number]

export type AuthPermissionView = {
  authorized: boolean
  via: 'unlocked' | 'session' | 'bearer' | 'none'
  apiToken?: { permissions: ApiTokenPermission[] }
}

export const REMOTE_EXEC_DENIED =
  'API token lacks remote_exec permission. Create a token with “Allow remote command execution” in Settings → API & MCP (or use a browser session).'

export const LOCAL_SOURCE_REMOTE_EXEC_DENIED =
  'API tokens need the remote_exec permission to back up local paths outside BACKUP_STORAGE_PATH. Create a token with “Allow remote command execution” in Settings → API & MCP (or use a browser session).'

export const READ_ONLY_DOWNLOAD_DENIED =
  'API token is read_only. Downloading backup contents requires a token without read_only (or a browser session).'

export const READ_ONLY_FILES_DENIED =
  'API token is read_only. Browsing or downloading backup files requires a token without read_only (or a browser session).'

export const RESTORE_RETARGET_DENIED =
  'API tokens need the remote_exec permission to restore onto a different path, database, volume, or host. Restore in place (omit the target fields and allowRetarget) or use a token with remote_exec (or a browser session).'

export function isApiTokenPermission(value: string): value is ApiTokenPermission {
  return (API_TOKEN_PERMISSIONS as readonly string[]).includes(value)
}

/** Parse JSON array stored on api_tokens.permissions; unknown entries ignored. */
export function parseApiTokenPermissions(
  raw: string | null | undefined
): ApiTokenPermission[] {
  if (!raw || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: ApiTokenPermission[] = []
    for (const item of parsed) {
      if (typeof item === 'string' && isApiTokenPermission(item) && !out.includes(item)) {
        out.push(item)
      }
    }
    return out
  } catch {
    return []
  }
}

export function serializeApiTokenPermissions(
  permissions: readonly ApiTokenPermission[]
): string {
  const unique = [...new Set(permissions.filter(isApiTokenPermission))]
  return JSON.stringify(unique)
}

export function normalizeApiTokenPermissionsInput(
  input: unknown
): ApiTokenPermission[] {
  if (input == null) return []
  if (!Array.isArray(input)) {
    throw new Error('permissions must be an array')
  }
  const out: ApiTokenPermission[] = []
  for (const item of input) {
    if (typeof item !== 'string' || !isApiTokenPermission(item)) {
      throw new Error(`Unknown permission: ${String(item)}`)
    }
    if (!out.includes(item)) out.push(item)
  }
  if (out.includes('read_only') && out.includes('remote_exec')) {
    throw new Error('read_only cannot be combined with remote_exec')
  }
  return out
}

/**
 * Session and unlocked modes are full operator.
 * Bearer tokens only get explicitly granted permissions.
 */
export function authHasPermission(
  auth: AuthPermissionView,
  permission: ApiTokenPermission
): boolean {
  if (!auth.authorized) return false
  if (auth.via === 'session' || auth.via === 'unlocked') return true
  if (auth.via === 'bearer') {
    return Boolean(auth.apiToken?.permissions.includes(permission))
  }
  return false
}

export function authAllowsRemoteExec(auth: AuthPermissionView): boolean {
  return authHasPermission(auth, 'remote_exec')
}

export const S3_PRIVATE_ENDPOINT_DENIED =
  'API tokens need the remote_exec permission to allow an S3 storage on the local network. It makes LazyBackup send requests to private addresses. Create a token with “Allow remote command execution” (or use a browser session).'

/**
 * Turning on "This storage is on my local network" opens HTTP requests into the
 * LAN, so Bearer callers need remote_exec. Already-enabled profiles can still be
 * edited (and turning it off is always allowed).
 */
export function s3PrivateEndpointChangeRequiresRemoteExec(
  incoming: boolean | null | undefined,
  existing?: boolean | null
): boolean {
  return incoming === true && existing !== true
}

export function assertCanAllowPrivateS3Endpoint(
  auth: AuthPermissionView,
  incoming: boolean | null | undefined,
  existing?: boolean | null
): void {
  if (!s3PrivateEndpointChangeRequiresRemoteExec(incoming, existing)) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(S3_PRIVATE_ENDPOINT_DENIED)
  }
}

export const AUTHORIZE_KEYS_DENIED =
  'API token lacks authorize_keys permission. Create a token with “Allow authorizing SSH keys” in Settings → API & MCP (remote_exec also allows it).'

/**
 * Installing a caller's public key on a server (sshya link). It is as strong as
 * remote_exec (the caller gets a shell), so remote_exec implies it; on its own it
 * can be combined with read_only because it changes no LazyBackup state.
 */
export function authAllowsAuthorizeKeys(auth: AuthPermissionView): boolean {
  return authHasPermission(auth, 'authorize_keys') || authAllowsRemoteExec(auth)
}

/**
 * Session/unlocked always write. Bearer tokens with read_only cannot mutate
 * (except by-id probes: validate_backup / test of a stored endpoint).
 */
export function authAllowsWrite(auth: AuthPermissionView): boolean {
  if (!auth.authorized) return false
  if (auth.via === 'session' || auth.via === 'unlocked') return true
  if (auth.via === 'bearer') {
    return !auth.apiToken?.permissions.includes('read_only')
  }
  return false
}

export const READ_ONLY_DENIED =
  'API token is read_only. Use a token without that permission (or a browser session) to make changes.'

export class ReadOnlyPermissionError extends Error {
  readonly status = 403

  constructor(message = READ_ONLY_DENIED) {
    super(message)
    this.name = 'ReadOnlyPermissionError'
  }
}

/**
 * GET always; by-id probes (validate / test configured resource) and /mcp for
 * read_only bearers. Ad-hoc probes with caller-supplied targets are denied:
 * they would let a read_only token SSRF/port-scan from this host or a
 * configured SSH server.
 */
export function isReadOnlyApiException(method: string, pathname: string): boolean {
  const m = method.toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true
  if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return true
  // The route enforces authorize_keys itself; it changes no LazyBackup state.
  if ((m === 'POST' || m === 'DELETE') && /^\/api\/servers\/[^/]+\/authorize-key$/.test(pathname)) {
    return true
  }
  if (m !== 'POST') return false
  // Only tests that use already-stored endpoints. `POST /api/servers/test`,
  // `/api/s3-profiles/test`, `/api/git-repos/test`, and
  // `/api/backups/database/test` accept arbitrary hosts/URLs and are excluded.
  if (/^\/api\/backups\/[^/]+\/validate$/.test(pathname)) return true
  // Quick verification is metadata-only and side-effect free; the verify route
  // itself refuses deep checks (readData) for read_only tokens with 403.
  if (/^\/api\/backups\/[^/]+\/verify$/.test(pathname)) return true
  if (/^\/api\/servers\/[^/]+\/test$/.test(pathname)) return true
  if (/^\/api\/s3-profiles\/[^/]+\/test$/.test(pathname)) return true
  return false
}

/** Who may set an app password: browser session or unlocked first-run. */
export function allowsPasswordSet(via: AuthPermissionView['via']): boolean {
  return via === 'session' || via === 'unlocked'
}

/**
 * Setting or changing non-empty pre-backup commands is remote execution.
 * Clearing commands, or leaving them unchanged, does not require remote_exec.
 */
export function preBackupChangeRequiresRemoteExec(
  incoming: string | null | undefined,
  existing?: string | null
): boolean {
  return lifecycleCommandChangeRequiresRemoteExec(incoming, existing)
}

/**
 * Command fields that make this host (or the source server) run shell code.
 * Pre-backup runs before the transfer; post-backup and on-failure run after it
 * (or after it fails) on the same host, so they need the same permission.
 */
export const LIFECYCLE_COMMAND_FIELDS = [
  'preBackupCommands',
  'postBackupCommands',
  'onFailureCommands',
] as const

export type LifecycleCommandField = (typeof LIFECYCLE_COMMAND_FIELDS)[number]

export type LifecycleCommandValues = Partial<
  Record<LifecycleCommandField, string | null | undefined>
>

/** One field's text is new/changed and non-empty (clearing never needs it). */
export function lifecycleCommandChangeRequiresRemoteExec(
  incoming: string | null | undefined,
  existing?: string | null
): boolean {
  const next = (incoming ?? '').trim()
  if (!next) return false
  const prev = (existing ?? '').trim()
  return next !== prev
}

export function assertCanSetPreBackupCommands(
  auth: AuthPermissionView,
  incoming: string | null | undefined,
  existing?: string | null
): void {
  assertCanSetLifecycleCommands(
    auth,
    { preBackupCommands: incoming },
    { preBackupCommands: existing }
  )
}

/** Gateway for pre-backup, post-backup and on-failure command edits. */
export function assertCanSetLifecycleCommands(
  auth: AuthPermissionView,
  incoming: LifecycleCommandValues,
  existing?: LifecycleCommandValues
): void {
  for (const field of LIFECYCLE_COMMAND_FIELDS) {
    const next = incoming[field]
    if (next === undefined) continue
    if (!lifecycleCommandChangeRequiresRemoteExec(next, existing?.[field])) continue
    if (!authAllowsRemoteExec(auth)) {
      throw new RemoteExecPermissionError()
    }
  }
}

/**
 * Backing up a local path outside BACKUP_STORAGE_PATH reads this host's own
 * filesystem (instance database, `~/.ssh`, application data) and the artifact
 * can then be downloaded. Treat it as remote execution.
 */
export function assertCanBackUpLocalSource(
  auth: AuthPermissionView,
  outsideBackupStorage: boolean
): void {
  if (!outsideBackupStorage) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(LOCAL_SOURCE_REMOTE_EXEC_DENIED)
  }
}

/**
 * A restore that is not the run's original target writes data somewhere the
 * token's creator did not configure as this job's source (another path, host,
 * database, or volume). Only remote_exec tokens may do that; in-place restores
 * stay allowed for plain write tokens.
 */
export function assertCanRetargetRestore(
  auth: AuthPermissionView,
  retargets: boolean
): void {
  if (!retargets) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(RESTORE_RETARGET_DENIED)
  }
}

/**
 * Moving a job that still carries shell commands to another source host (or
 * from an SSH host to this host) runs those commands somewhere new. The command
 * text is unchanged, but the effect is still remote execution.
 */
export function preBackupRetargetRequiresRemoteExec(input: {
  incomingCommands: string | null | undefined
  existingCommands: string | null | undefined
  sourceEndpointChanged: boolean
}): boolean {
  return lifecycleRetargetRequiresRemoteExec({
    incoming: { preBackupCommands: input.incomingCommands },
    existing: { preBackupCommands: input.existingCommands },
    sourceEndpointChanged: input.sourceEndpointChanged,
  })
}

/** Any pre/post/on-failure command would run on the new source endpoint. */
export function lifecycleRetargetRequiresRemoteExec(input: {
  incoming: LifecycleCommandValues
  existing: LifecycleCommandValues
  sourceEndpointChanged: boolean
}): boolean {
  if (!input.sourceEndpointChanged) return false
  return LIFECYCLE_COMMAND_FIELDS.some((field) => {
    // undefined = field omitted from a full-config PUT, so the stored value stays.
    const effective =
      input.incoming[field] === undefined ? input.existing[field] : input.incoming[field]
    return Boolean((effective ?? '').trim())
  })
}

export function assertCanRetargetPreBackupCommands(
  auth: AuthPermissionView,
  incoming: string | null | undefined,
  existing: string | null | undefined,
  sourceEndpointChanged: boolean
): void {
  assertCanRetargetLifecycleCommands(
    auth,
    { preBackupCommands: incoming },
    { preBackupCommands: existing },
    sourceEndpointChanged
  )
}

export function assertCanRetargetLifecycleCommands(
  auth: AuthPermissionView,
  incoming: LifecycleCommandValues,
  existing: LifecycleCommandValues,
  sourceEndpointChanged: boolean
): void {
  if (
    !lifecycleRetargetRequiresRemoteExec({
      incoming,
      existing,
      sourceEndpointChanged,
    })
  ) {
    return
  }
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(
      'API token lacks remote_exec permission. Moving a backup with pre-backup, post-backup or on-failure commands to another source host would run those commands on the new host.'
    )
  }
}

export class RemoteExecPermissionError extends Error {
  readonly status = 403

  constructor(message = REMOTE_EXEC_DENIED) {
    super(message)
    this.name = 'RemoteExecPermissionError'
  }
}

export type StopContainerPermissionValues = {
  stopContainers?: string[] | null
  stopVolumeContainers?: boolean | null
}

function activeStopContainerNames(value: string[] | null | undefined): string {
  if (!Array.isArray(value)) return '[]'
  const names = [...new Set(value.map((name) => name.trim()).filter(Boolean))].sort()
  return names.length ? JSON.stringify(names) : '[]'
}

export function stopContainersChangeRequiresRemoteExec(
  incoming: StopContainerPermissionValues,
  existing?: StopContainerPermissionValues
): boolean {
  const nextContainers = activeStopContainerNames(incoming.stopContainers)
  const nextVolume = incoming.stopVolumeContainers === true
  const prevContainers = activeStopContainerNames(existing?.stopContainers)
  const prevVolume = existing?.stopVolumeContainers === true
  const containersChanged =
    nextContainers !== '[]' && nextContainers !== prevContainers
  const volumeChanged = nextVolume && !prevVolume
  return containersChanged || volumeChanged
}

/** Stopping containers is remote execution (same gate as backup commands). */
export function assertCanSetContainerStops(
  auth: AuthPermissionView,
  incoming: StopContainerPermissionValues,
  existing?: StopContainerPermissionValues
): void {
  if (!stopContainersChangeRequiresRemoteExec(incoming, existing)) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(
      'API tokens need the remote_exec permission to stop containers during a backup. Create a token with “Allow remote command execution” (or use a browser session).'
    )
  }
}

/**
 * Moving a backup that stops containers to another source host runs docker
 * stop/start there; treat it like moving shell commands.
 */
export function assertCanRetargetContainerStops(
  auth: AuthPermissionView,
  incoming: StopContainerPermissionValues,
  existing: StopContainerPermissionValues,
  sourceEndpointChanged: boolean
): void {
  if (!sourceEndpointChanged) return
  const effective: StopContainerPermissionValues = {
    stopContainers:
      incoming.stopContainers === undefined
        ? existing.stopContainers
        : incoming.stopContainers,
    stopVolumeContainers:
      incoming.stopVolumeContainers === undefined
        ? existing.stopVolumeContainers
        : incoming.stopVolumeContainers,
  }
  const active =
    activeStopContainerNames(effective.stopContainers) !== '[]' ||
    effective.stopVolumeContainers === true
  if (!active) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(
      'API token lacks remote_exec permission. Moving a backup that stops containers to another source host would stop and start containers on the new host.'
    )
  }
}

export const RESTORE_TEST_IMAGE_DENIED =
  'API tokens need the remote_exec permission to set a restore test image. The image runs containers on this host or the source server. Create a token with “Allow remote command execution” (or use a browser session).'

/**
 * A restore test image runs containers (arbitrary local/remote code), so
 * setting or changing a non-empty image needs remote_exec. Clearing it or
 * leaving it unchanged does not.
 */
export function restoreTestImageChangeRequiresRemoteExec(
  incoming: string | null | undefined,
  existing?: string | null
): boolean {
  if (incoming === undefined) return false
  const next = (incoming ?? '').trim()
  if (!next) return false
  const prev = (existing ?? '').trim()
  return next !== prev
}

export function assertCanSetRestoreTestImage(
  auth: AuthPermissionView,
  incoming: string | null | undefined,
  existing?: string | null
): void {
  if (!restoreTestImageChangeRequiresRemoteExec(incoming, existing)) return
  if (!authAllowsRemoteExec(auth)) {
    throw new RemoteExecPermissionError(RESTORE_TEST_IMAGE_DENIED)
  }
}
