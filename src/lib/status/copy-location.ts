import {
  serverPhysicalEndpointIdentity,
  type ServerEndpointDetails,
} from '@/lib/backup/destination-identity'

/**
 * Pure rules for where enabled backups keep their copies and how many restore
 * points they keep. The loader supplies the physical filesystem exemption for
 * local destinations so these stay easy to test.
 */

export type StatusLocationConfig = {
  id: string
  name: string
  enabled: boolean
  sourceKind: string
  sourceType: string
  serverId?: string | null
  sourcePath: string
  destinationKind: string
  destinationServerId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  destinationPath: string
  copyOfConfigId?: string | null
  enableVersioning?: boolean | null
  enableFileRetention?: boolean | null
  retentionMaxAge?: number | null
  retentionMinKeep?: number | null
  deleteExtraneous?: boolean | null
  enableDedup?: boolean | null
  enableEncryption?: boolean | null
}

/** True when every run lands in its own archive instead of overwriting one. */
function archivesAccumulatePerRun(config: StatusLocationConfig): boolean {
  // Instance archives are named lazybackup-instance-<timestamp>, so non-versioned
  // runs already keep separate files (file retention only prunes old ones).
  return config.sourceType === 'lazybackup_instance'
}

/**
 * Whether a backup keeps more than the newest restore point. Without
 * versioning, trees and fixed-name archives are overwritten by every run. The
 * exception is a plain folder copy with file retention: that mode exists for
 * folders of dated dumps, where older files stay as older restore points.
 */
export function keepsMultipleRestorePoints(config: StatusLocationConfig): boolean {
  if (config.enableVersioning) return true
  if (
    config.enableFileRetention &&
    !config.copyOfConfigId &&
    config.sourceType === 'path' &&
    !config.enableDedup &&
    !config.enableEncryption
  ) {
    return true
  }
  return archivesAccumulatePerRun(config)
}

export type SingleRestorePointEntry = {
  id: string
  name: string
  deleteExtraneous: boolean
}

/**
 * Enabled parent backups that keep one restore point, split by intent in the
 * UI via `deleteExtraneous`. A versioned linked copy covers its parent.
 */
export function collectSingleRestorePointParents(
  configs: readonly StatusLocationConfig[]
): SingleRestorePointEntry[] {
  const copiesByParent = new Map<string, StatusLocationConfig[]>()
  for (const config of configs) {
    if (!config.enabled || !config.copyOfConfigId) continue
    const list = copiesByParent.get(config.copyOfConfigId) ?? []
    list.push(config)
    copiesByParent.set(config.copyOfConfigId, list)
  }

  const entries: SingleRestorePointEntry[] = []
  for (const config of configs) {
    if (!config.enabled || config.copyOfConfigId) continue
    if (keepsMultipleRestorePoints(config)) continue
    const covered = (copiesByParent.get(config.id) ?? []).some((copy) =>
      keepsMultipleRestorePoints(copy)
    )
    if (covered) continue
    entries.push({
      id: config.id,
      name: config.name,
      deleteExtraneous: Boolean(config.deleteExtraneous),
    })
  }
  return entries
}

function serverHostIdentity(
  server: Pick<ServerEndpointDetails, 'host' | 'port'> | null | undefined
): string | null {
  // '/' keeps usernames out: absolute paths on two server rows for one host
  // are the same machine regardless of the login user.
  return serverPhysicalEndpointIdentity(server ?? null, '/')
}

export type ServerByHostId = ReadonlyMap<
  string,
  Pick<ServerEndpointDetails, 'host' | 'port'> & { username?: string | null }
>

function sourceMachineIdentity(
  config: StatusLocationConfig,
  serversById: ServerByHostId,
  localPathIsThisHost: (path: string) => boolean
): string | null {
  if (config.sourceKind === 'local') {
    // A folder mounted from a NAS is not this machine's data.
    return config.sourceType !== 'path' || localPathIsThisHost(config.sourcePath)
      ? 'local'
      : null
  }
  if (config.sourceKind === 'server') {
    const server = config.serverId ? serversById.get(config.serverId) : null
    return serverHostIdentity(server)
  }
  return null
}

function destinationMachineIdentity(
  config: StatusLocationConfig,
  serversById: ServerByHostId,
  localPathIsThisHost: (path: string) => boolean
): string | null {
  if (config.destinationKind === 'local') {
    return localPathIsThisHost(config.destinationPath) ? 'local' : 'local-other'
  }
  if (config.destinationKind === 'server') {
    const server = config.destinationServerId
      ? serversById.get(config.destinationServerId)
      : null
    return serverHostIdentity(server)
  }
  if (config.destinationKind === 's3') {
    return `s3:${config.destinationS3ProfileId ?? config.destinationPath}`
  }
  if (config.destinationKind === 'peer') {
    return `peer:${config.destinationPeerId ?? config.destinationPath}`
  }
  return null
}

/**
 * Enabled parent backups whose destination is on the same machine as the
 * source (local -> local, or a server source and destination on one host) and
 * which have no enabled linked copy landing anywhere else.
 */
export function collectSameMachineCopyParents(
  configs: readonly StatusLocationConfig[],
  serversById: ServerByHostId,
  localPathIsThisHost: (path: string) => boolean
): Array<{ id: string; name: string }> {
  const copiesByParent = new Map<string, StatusLocationConfig[]>()
  for (const config of configs) {
    if (!config.enabled || !config.copyOfConfigId) continue
    const list = copiesByParent.get(config.copyOfConfigId) ?? []
    list.push(config)
    copiesByParent.set(config.copyOfConfigId, list)
  }

  const entries: Array<{ id: string; name: string }> = []
  for (const config of configs) {
    if (!config.enabled || config.copyOfConfigId) continue
    if (config.sourceType === 'lazybackup_instance') continue
    const source = sourceMachineIdentity(config, serversById, localPathIsThisHost)
    if (!source) continue
    const destination = destinationMachineIdentity(config, serversById, localPathIsThisHost)
    if (destination === 'local-other' || destination !== source) continue

    const copies = copiesByParent.get(config.id) ?? []
    const elsewhere = copies.some((copy) => {
      const copyDestination = destinationMachineIdentity(
        copy,
        serversById,
        localPathIsThisHost
      )
      return copyDestination !== null && copyDestination !== source
    })
    if (elsewhere) continue
    entries.push({ id: config.id, name: config.name })
  }
  return entries
}

/** Every enabled instance backup lands on this host's local disk. */
export function allEnabledInstanceBackupsOnThisHost(
  configs: readonly StatusLocationConfig[],
  localPathIsThisHost: (path: string) => boolean
): boolean {
  const enabled = configs.filter(
    (config) => config.enabled && config.sourceType === 'lazybackup_instance'
  )
  if (enabled.length === 0) return false
  return enabled.every(
    (config) =>
      config.destinationKind === 'local' &&
      localPathIsThisHost(config.destinationPath)
  )
}
