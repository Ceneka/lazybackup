import {
  pickContextFields,
  withPayloadDefaults,
  type NotificationContextFields,
} from '@/lib/notify/failure-webhook'
import { parseRestoreSnapshot } from '@/lib/backup/restore-snapshot'
import {
  INSTANCE_NAME_SETTING_KEY,
  PUBLIC_URL_SETTING_KEY,
  resolveInstanceName,
  resolvePublicOrigin,
} from '@/lib/notify/settings'

export type NotificationIdentity = {
  publicUrl: string | null
  instanceName: string
}

export type BackupNoticeContext = {
  configId: string | null
  backupName: string | null
  successPingUrl: string | null
  hasWarnings: boolean | null
  logOutput: string | null
  mailboxPending: boolean | null
  status: string | null
  serverName: string
  source: string
  destination: string
}

function nonEmptyId(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** Settings (publicUrl/instanceName) with the AUTH_PUBLIC_URL fallback. */
export async function loadNotificationIdentity(): Promise<NotificationIdentity> {
  let rawPublicUrl: string | null = null
  let rawInstanceName: string | null = null
  try {
    const [{ db }, { settings }, { inArray }] = await Promise.all([
      import('@/lib/db'),
      import('@/lib/db/schema'),
      import('drizzle-orm'),
    ])
    const rows = await db.query.settings.findMany({
      where: inArray(settings.key, [PUBLIC_URL_SETTING_KEY, INSTANCE_NAME_SETTING_KEY]),
      columns: { key: true, value: true },
    })
    for (const row of rows) {
      if (row.key === PUBLIC_URL_SETTING_KEY) rawPublicUrl = row.value
      if (row.key === INSTANCE_NAME_SETTING_KEY) rawInstanceName = row.value
    }
  } catch {
    // Before migrations (startup failure alert) the settings table may not
    // exist yet; env fallbacks still work.
  }
  return {
    publicUrl: resolvePublicOrigin(rawPublicUrl),
    instanceName: resolveInstanceName(rawInstanceName),
  }
}

function hostLabel(kind: string, name: string | null, id: string | null): string {
  if (kind === 'local') return 'This host'
  if (kind === 's3') return name ? `S3 ${name}` : 'S3'
  if (kind === 'peer') return `Bro Space ${name ?? id ?? 'peer'}`
  return name ?? id ?? 'server'
}

function describeSource(input: {
  sourceKind: string
  sourceType: string
  sourcePath: string
  serverName: string | null
  s3Name: string | null
  gitName: string | null
}): { serverName: string; source: string } {
  const kind = input.sourceKind
  const serverName = kind === 'server' ? input.serverName ?? 'server' : 'This host'
  if (input.sourceType === 'lazybackup_instance') {
    return { serverName: 'This host', source: 'LazyBackup instance' }
  }
  if (input.sourceType === 'git_repo' || kind === 'git') {
    return {
      serverName: 'This host',
      source: input.gitName ? `Git ${input.gitName}` : 'Git repository',
    }
  }
  if (kind === 's3') {
    return {
      serverName: 'This host',
      source: `${hostLabel('s3', input.s3Name, null)}: ${input.sourcePath}`,
    }
  }
  if (input.sourceType === 'docker_volume') {
    return { serverName, source: `${hostLabel(kind, input.serverName, null)}: volume ${input.sourcePath}` }
  }
  if (input.sourceType === 'database') {
    return { serverName, source: `${hostLabel(kind, input.serverName, null)}: database ${input.sourcePath}` }
  }
  return { serverName, source: `${hostLabel(kind, input.serverName, null)}: ${input.sourcePath}` }
}

function describeDestination(input: {
  destinationKind: string
  destinationPath: string
  serverName: string | null
  s3Name: string | null
  peerName: string | null
  peerId: string | null
}): string {
  const label =
    input.destinationKind === 'server'
      ? input.serverName ?? 'server'
      : input.destinationKind === 's3'
        ? input.s3Name
          ? `S3 ${input.s3Name}`
          : 'S3'
        : input.destinationKind === 'peer'
          ? `Bro Space ${input.peerName ?? input.peerId ?? 'peer'}`
          : 'This host'
  return `${label}: ${input.destinationPath}`
}

export async function loadBackupNoticeContext(input: {
  historyId?: string | null
  configId?: string | null
}): Promise<BackupNoticeContext | null> {
  try {
    const [{ db }, { backupHistory, backupConfigs, servers, s3Profiles, peers, gitRepos }, { eq, inArray }] =
      await Promise.all([
        import('@/lib/db'),
        import('@/lib/db/schema'),
        import('drizzle-orm'),
      ])
    let configId = nonEmptyId(input.configId)
    let history: {
      configId: string
      configSnapshot: string | null
      hasWarnings: boolean | null
      logOutput: string | null
      mailboxPending: boolean | null
      status: string
    } | null = null
    const historyId = nonEmptyId(input.historyId)
    if (historyId) {
      const row = await db.query.backupHistory.findFirst({
        where: eq(backupHistory.id, historyId),
        columns: {
          configId: true,
          configSnapshot: true,
          hasWarnings: true,
          logOutput: true,
          mailboxPending: true,
          status: true,
        },
      })
      if (row) {
        history = row
        configId = configId ?? row.configId
      }
    }
    const config = configId
      ? await db.query.backupConfigs.findFirst({
          where: eq(backupConfigs.id, configId),
        })
      : null
    if (!config && !history) return null

    const snapshot = parseRestoreSnapshot(history?.configSnapshot)
    const sourceKind = snapshot?.sourceKind ?? config?.sourceKind ?? 'local'
    const sourceType = snapshot?.sourceType ?? config?.sourceType ?? 'path'
    const sourcePath = snapshot?.sourcePath ?? config?.sourcePath ?? ''
    const sourceServerId = snapshot ? snapshot.serverId : config?.serverId ?? null
    const sourceS3Id = snapshot ? snapshot.sourceS3ProfileId : config?.sourceS3ProfileId ?? null
    const sourceGitId = snapshot ? snapshot.sourceGitRepoId : config?.sourceGitRepoId ?? null
    const destinationKind =
      snapshot?.destinationKind ?? config?.destinationKind ?? 'local'
    const destinationPath =
      snapshot?.destinationPath ?? config?.destinationPath ?? ''
    const destinationServerId = snapshot
      ? snapshot.destinationServerId
      : config?.destinationServerId ?? null
    const destinationS3Id = snapshot
      ? snapshot.destinationS3ProfileId
      : config?.destinationS3ProfileId ?? null
    const destinationPeerId = snapshot
      ? snapshot.destinationPeerId
      : config?.destinationPeerId ?? null

    const serverIds = [...new Set([sourceServerId, destinationServerId].filter(Boolean) as string[])]
    const s3Ids = [...new Set([sourceS3Id, destinationS3Id].filter(Boolean) as string[])]
    const [serverRows, s3Rows, peerRows, gitRows] = await Promise.all([
      serverIds.length
        ? db
            .select({ id: servers.id, name: servers.name })
            .from(servers)
            .where(inArray(servers.id, serverIds))
        : [],
      s3Ids.length
        ? db
            .select({ id: s3Profiles.id, name: s3Profiles.name })
            .from(s3Profiles)
            .where(inArray(s3Profiles.id, s3Ids))
        : [],
      destinationPeerId
        ? db
            .select({ id: peers.id, name: peers.name })
            .from(peers)
            .where(eq(peers.id, destinationPeerId))
        : [],
      sourceGitId
        ? db
            .select({ id: gitRepos.id, name: gitRepos.name })
            .from(gitRepos)
            .where(eq(gitRepos.id, sourceGitId))
        : [],
    ])
    const serverNames = new Map(serverRows.map((row) => [row.id, row.name]))
    const s3Names = new Map(s3Rows.map((row) => [row.id, row.name]))
    const peerName = peerRows[0]?.name ?? null
    const gitName = gitRows[0]?.name ?? null
    const source = describeSource({
      sourceKind,
      sourceType,
      sourcePath,
      serverName: sourceServerId ? serverNames.get(sourceServerId) ?? sourceServerId : null,
      s3Name: sourceS3Id ? s3Names.get(sourceS3Id) ?? sourceS3Id : null,
      gitName,
    })
    const destination = describeDestination({
      destinationKind,
      destinationPath,
      serverName: destinationServerId
        ? serverNames.get(destinationServerId) ?? destinationServerId
        : null,
      s3Name: destinationS3Id ? s3Names.get(destinationS3Id) ?? destinationS3Id : null,
      peerName,
      peerId: destinationPeerId,
    })

    return {
      configId: config?.id ?? history?.configId ?? null,
      backupName: config?.name ?? null,
      successPingUrl: config?.successPingUrl?.trim() || null,
      hasWarnings: history?.hasWarnings ?? null,
      logOutput: history?.logOutput ?? null,
      mailboxPending: history?.mailboxPending ?? null,
      status: history?.status ?? null,
      serverName: source.serverName,
      source: source.source,
      destination: destination,
    }
  } catch {
    return null
  }
}

/** Page of the run or backup; empty when no public URL is known. */
export type EnrichableNotificationPayload = NotificationContextFields & {
  event: string;
  historyId: string;
  configId?: string | null;
  restoreId?: string;
  restoreTarget?: string;
};

export function buildNotificationUrl(
  publicUrl: string | null,
  payload: Pick<EnrichableNotificationPayload, 'event' | 'historyId' | 'configId' | 'restoreId'>
): string {
  if (!publicUrl) return ''
  const event = payload.event
  if (event === 'instance.startup_failed') return `${publicUrl}/`
  let path = ''
  if (event === 'backup.verify_failed' || event === 'backup.restore_test_failed') {
    path = payload.configId ? `/backups/${encodeURIComponent(payload.configId)}` : ''
  } else if (event === 'restore.failed') {
    path = payload.historyId
      ? `/history/${encodeURIComponent(payload.historyId)}`
      : payload.configId
        ? `/backups/${encodeURIComponent(payload.configId)}`
        : ''
  } else {
    path = payload.historyId
      ? `/history/${encodeURIComponent(payload.historyId)}`
      : payload.configId
        ? `/backups/${encodeURIComponent(payload.configId)}`
        : ''
  }
  return path ? `${publicUrl}${path}` : ''
}

/**
 * Fill the server/source/destination/link/instance fields for any event.
 * Explicitly set fields win; missing ones are loaded from the config and run.
 */
export async function enrichNotificationPayload<T extends EnrichableNotificationPayload>(
  payload: T
): Promise<T> {
  const identity = await loadNotificationIdentity()
  const ctx: NotificationContextFields = {}
  if (payload.event === 'instance.startup_failed') {
    ctx.serverName = 'This host'
    ctx.source = ''
    ctx.destination = ''
  } else {
    const verifyLike =
      payload.event === 'backup.verify_failed' ||
      payload.event === 'backup.restore_test_failed'
    const info = await loadBackupNoticeContext({
      historyId: verifyLike ? null : payload.historyId,
      configId: payload.configId,
    })
    ctx.serverName = info?.serverName ?? 'This host'
    ctx.source = info?.source ?? ''
    ctx.destination = info?.destination ?? ''
  }
  if (payload.event === 'restore.failed' && payload.restoreTarget?.trim()) {
    ctx.destination = payload.restoreTarget.trim()
  }
  const url =
    payload.url !== undefined
      ? payload.url
      : buildNotificationUrl(identity.publicUrl, payload)
  return withPayloadDefaults({
    ...payload,
    ...pickContextFields(ctx),
    ...(payload.serverName !== undefined ? { serverName: payload.serverName } : {}),
    ...(payload.source !== undefined ? { source: payload.source } : {}),
    ...(payload.destination !== undefined ? { destination: payload.destination } : {}),
    url,
    instanceName:
      payload.instanceName !== undefined ? payload.instanceName : identity.instanceName,
  })
}
