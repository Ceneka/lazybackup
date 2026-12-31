import { redactServer, redactSshKey } from '@/lib/api/redact'
import { APP_VERSION } from '@/lib/app-version'
import { SENSITIVE_SETTING_KEYS } from '@/lib/auth/constants'
import { db } from '@/lib/db'
import {
  backupConfigs,
  gitRepos,
  notificationChannels,
  s3Profiles,
  servers,
  settings,
  sshKeys,
} from '@/lib/db/schema'
import { parseWebhookHeaders } from '@/lib/notify/failure-webhook'

const SENSITIVE_KEY_SET = new Set<string>(SENSITIVE_SETTING_KEYS)

const HEADER_SETTING_KEYS = new Set([
  'failureWebhookHeaders',
  'successPingHeaders',
])

/** Webhook / ping URLs embed bot tokens and per-check UUIDs in the path. */
const URL_SETTING_KEYS = new Set(['failureWebhookUrl', 'successPingUrl'])

/** Bodies are operator-authored templates and may contain secrets. */
const BODY_SETTING_KEYS = new Set(['failureWebhookBody', 'successPingBody'])

/** Header names whose values are not treated as credentials. */
const PASSTHROUGH_HEADER_NAMES = new Set(['content-type', 'accept'])

const SECRET_KEY_PATTERN = /hash|secret|password|identity|privatekey|passphrase|tokenhash/i

export type ExportServerRow = {
  id: string
  name: string
  host: string
  port: number
  username: string
  authType: string
  password?: string | null
  privateKey?: string | null
  sshKeyId?: string | null
  systemKeyPath?: string | null
}

export type ExportSshKeyRow = {
  id: string
  name: string
  privateKeyContent?: string | null
  privateKeyPath?: string | null
}

export type ExportS3Row = {
  id: string
  name: string
  endpoint: string
  region: string
  bucket: string
  forcePathStyle: boolean
  allowPrivateEndpoint?: boolean | null
  accessKeyId?: string | null
  secretAccessKey?: string | null
}

export type ExportGitRepoRow = {
  id: string
  name: string
  url: string
  sshKeyId?: string | null
}

export type ExportBackupRow = {
  id: string
  name: string
  enabled: boolean
  sourceKind: string
  destinationKind: string
  serverId?: string | null
  destinationServerId?: string | null
  sourceS3ProfileId?: string | null
  sourceGitRepoId?: string | null
  destinationS3ProfileId?: string | null
  destinationPeerId?: string | null
  sourceType: string
  sourcePath: string
  destinationPath: string
  schedule: string
  excludePatterns?: string | null
  includePaths?: string | null
  /** Shell commands (exported as plain config text; they are not secrets by key). */
  preBackupCommands?: string | null
  postBackupCommands?: string | null
  onFailureCommands?: string | null
  /** Optional transfer cap in KiB/s (NULL = unlimited). */
  bandwidthLimitKbps?: number | null
  /** Optional wall-clock limit in minutes (NULL = no limit). */
  runTimeoutMinutes?: number | null
  /** Scheduled restore test interval in days (NULL/0 = off). */
  restoreTestIntervalDays?: number | null
  /** Optional Docker image for the disposable database restore test. */
  restoreTestImage?: string | null
  successPingUrl?: string | null
  /** Linked copy: parent backup id (the copy has no source of its own). */
  copyOfConfigId?: string | null
  enableEncryption: boolean
  enableDedup?: boolean
  deleteExtraneous: boolean
  /** Plain path trees only: rsync preserve hard links/ACLs/xattrs/sparse/numeric ids. */
  preserveMetadata?: boolean
  allowEmptySource?: boolean
  enableVersioning: boolean
  versionsToKeep?: number | null
  versionRetentionMode?: string | null
  gfsKeepDaily?: number | null
  gfsKeepWeekly?: number | null
  gfsKeepMonthly?: number | null
  enableFileRetention: boolean
  retentionMaxAge?: number | null
  retentionMaxAgeUnit?: string | null
  retentionMinKeep?: number | null
  dbEngine?: string | null
  dbClient?: string | null
  dbContainer?: string | null
  dbHost?: string | null
  dbPort?: number | null
  dbUser?: string | null
  dbPassword?: string | null
  instanceBackupPassphrase?: string | null
}

export type ExportSettingRow = {
  key: string
  value: string | null
}

export type ExportNotificationChannelRow = {
  id: string
  name: string
  type: string
  enabled: boolean
  config: string
  events: string
  lastError?: string | null
  lastSentAt?: Date | string | null
}

export type ConfigExportInput = {
  servers: ExportServerRow[]
  sshKeys: ExportSshKeyRow[]
  s3Profiles: ExportS3Row[]
  gitRepos?: ExportGitRepoRow[]
  backupConfigs: ExportBackupRow[]
  settings: ExportSettingRow[]
  notificationChannels?: ExportNotificationChannelRow[]
  exportedAt?: Date
  version?: string
}

export type ConfigExportSnapshot = {
  metadata: {
    exportedAt: string
    version: string
  }
  servers: Array<{
    id: string
    name: string
    host: string
    port: number
    username: string
    authType: string
    sshKeyId: string | null
    systemKeyPath: string | null
    hasPassword: boolean
    hasPrivateKey: boolean
  }>
  sshKeys: Array<{
    id: string
    name: string
    hasContent: boolean
    usesPath: boolean
  }>
  s3Profiles: Array<{
    id: string
    name: string
    endpoint: string
    region: string
    bucket: string
    forcePathStyle: boolean
    allowPrivateEndpoint: boolean
  }>
  gitRepos: Array<{
    id: string
    name: string
    url: string
    sshKeyId: string | null
  }>
  backupConfigs: Array<{
    id: string
    name: string
    enabled: boolean
    sourceKind: string
    destinationKind: string
    serverId: string | null
    destinationServerId: string | null
    sourceS3ProfileId: string | null
    sourceGitRepoId: string | null
    destinationS3ProfileId: string | null
    destinationPeerId: string | null
    sourceType: string
    sourcePath: string
    destinationPath: string
    schedule: string
    excludePatterns: string | null
    includePaths: string | null
    preBackupCommands: string | null
    postBackupCommands: string | null
    onFailureCommands: string | null
    bandwidthLimitKbps: number | null
    runTimeoutMinutes: number | null
    restoreTestIntervalDays: number | null
    restoreTestImage: string | null
    successPingUrl: string | null
    copyOfConfigId: string | null
    enableEncryption: boolean
    enableDedup: boolean
    deleteExtraneous: boolean
    preserveMetadata: boolean
    allowEmptySource: boolean
    enableVersioning: boolean
    versionsToKeep: number | null
    versionRetentionMode: string | null
    gfsKeepDaily: number | null
    gfsKeepWeekly: number | null
    gfsKeepMonthly: number | null
    enableFileRetention: boolean
    retentionMaxAge: number | null
    retentionMaxAgeUnit: string | null
    retentionMinKeep: number | null
    dbEngine: string | null
    dbClient: string | null
    dbContainer: string | null
    dbHost: string | null
    dbPort: number | null
    dbUser: string | null
    hasDbPassword: boolean
    hasInstanceBackupPassphrase: boolean
  }>
  settings: Record<string, string | null>
  notificationChannels: Array<{
    id: string
    name: string
    type: string
    enabled: boolean
    config: Record<string, unknown>
    events: string[]
    lastError: string | null
  }>
}

function isSecretSettingKey(key: string): boolean {
  if (SENSITIVE_KEY_SET.has(key)) return true
  return SECRET_KEY_PATTERN.test(key)
}

/**
 * Keep header names, replace credential-like values with `***`.
 * Unparseable blobs become `***` so we never leak a raw secret string.
 */
export function redactExportHeaderSetting(raw: string | null): string | null {
  if (raw == null) return null
  if (!raw.trim()) return raw
  const parsed = parseWebhookHeaders(raw)
  if (!parsed.ok) {
    return '***'
  }
  const lines: string[] = []
  for (const [name, value] of Object.entries(parsed.headers)) {
    if (PASSTHROUGH_HEADER_NAMES.has(name.toLowerCase())) {
      lines.push(`${name}: ${value}`)
    } else {
      lines.push(`${name}: ***`)
    }
  }
  if (raw.trim().startsWith('{')) {
    const obj: Record<string, string> = {}
    for (const [name, value] of Object.entries(parsed.headers)) {
      obj[name] = PASSTHROUGH_HEADER_NAMES.has(name.toLowerCase()) ? value : '***'
    }
    return JSON.stringify(obj)
  }
  return lines.join('\n')
}

/**
 * Keep only scheme + host from webhook/ping URLs. The path often carries a
 * bot token or Healthchecks UUID, and the query can carry secrets too.
 */
export function redactExportUrl(raw: string | null): string | null {
  if (raw == null) return null
  if (!raw.trim()) return raw
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '***'
    return `${url.protocol}//${url.host}`
  } catch {
    return '***'
  }
}

export function redactExportBody(raw: string | null): string | null {
  if (raw == null) return null
  return raw.trim() ? '***' : raw
}

export function exportSettingsMap(
  rows: ExportSettingRow[]
): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const row of rows) {
    if (isSecretSettingKey(row.key)) continue
    if (HEADER_SETTING_KEYS.has(row.key)) {
      out[row.key] = redactExportHeaderSetting(row.value)
      continue
    }
    if (URL_SETTING_KEYS.has(row.key)) {
      out[row.key] = redactExportUrl(row.value)
      continue
    }
    if (BODY_SETTING_KEYS.has(row.key)) {
      out[row.key] = redactExportBody(row.value)
      continue
    }
    out[row.key] = row.value
  }
  return out
}

function exportServer(row: ExportServerRow) {
  const redacted = redactServer(row as unknown as Record<string, unknown>)
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    authType: row.authType,
    sshKeyId: row.sshKeyId ?? null,
    systemKeyPath: row.systemKeyPath ?? null,
    hasPassword: Boolean(redacted.hasPassword),
    hasPrivateKey: Boolean(redacted.hasPrivateKey),
  }
}

function exportSshKey(row: ExportSshKeyRow) {
  const redacted = redactSshKey(row as unknown as Record<string, unknown>)
  return {
    id: row.id,
    name: row.name,
    hasContent: Boolean(redacted.hasPrivateKeyContent),
    usesPath: Boolean(row.privateKeyPath?.trim()),
  }
}

function exportS3(row: ExportS3Row) {
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    forcePathStyle: Boolean(row.forcePathStyle),
    allowPrivateEndpoint: Boolean(row.allowPrivateEndpoint),
  }
}

function exportGitRepo(row: ExportGitRepoRow) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    sshKeyId: row.sshKeyId ?? null,
  }
}

function exportBackup(row: ExportBackupRow) {
  return {
    id: row.id,
    name: row.name,
    enabled: Boolean(row.enabled),
    sourceKind: row.sourceKind,
    destinationKind: row.destinationKind,
    serverId: row.serverId ?? null,
    destinationServerId: row.destinationServerId ?? null,
    sourceS3ProfileId: row.sourceS3ProfileId ?? null,
    sourceGitRepoId: row.sourceGitRepoId ?? null,
    destinationS3ProfileId: row.destinationS3ProfileId ?? null,
    destinationPeerId: row.destinationPeerId ?? null,
    sourceType: row.sourceType,
    sourcePath: row.sourcePath,
    destinationPath: row.destinationPath,
    schedule: row.schedule,
    excludePatterns: row.excludePatterns ?? null,
    includePaths: row.includePaths ?? null,
    preBackupCommands: row.preBackupCommands ?? null,
    postBackupCommands: row.postBackupCommands ?? null,
    onFailureCommands: row.onFailureCommands ?? null,
    bandwidthLimitKbps: row.bandwidthLimitKbps ?? null,
    runTimeoutMinutes: row.runTimeoutMinutes ?? null,
    restoreTestIntervalDays: row.restoreTestIntervalDays ?? null,
    restoreTestImage: row.restoreTestImage ?? null,
    successPingUrl: redactExportUrl(row.successPingUrl ?? null),
    copyOfConfigId: row.copyOfConfigId ?? null,
    enableEncryption: Boolean(row.enableEncryption),
    enableDedup: Boolean(row.enableDedup),
    deleteExtraneous: Boolean(row.deleteExtraneous),
    preserveMetadata: Boolean(row.preserveMetadata),
    allowEmptySource: Boolean(row.allowEmptySource),
    enableVersioning: Boolean(row.enableVersioning),
    versionsToKeep: row.versionsToKeep ?? null,
    versionRetentionMode: row.versionRetentionMode ?? "count",
    gfsKeepDaily: row.gfsKeepDaily ?? null,
    gfsKeepWeekly: row.gfsKeepWeekly ?? null,
    gfsKeepMonthly: row.gfsKeepMonthly ?? null,
    enableFileRetention: Boolean(row.enableFileRetention),
    retentionMaxAge: row.retentionMaxAge ?? null,
    retentionMaxAgeUnit: row.retentionMaxAgeUnit ?? null,
    retentionMinKeep: row.retentionMinKeep ?? null,
    dbEngine: row.dbEngine ?? null,
    dbClient: row.dbClient ?? null,
    dbContainer: row.dbContainer ?? null,
    dbHost: row.dbHost ?? null,
    dbPort: row.dbPort ?? null,
    dbUser: row.dbUser ?? null,
    hasDbPassword: Boolean(row.dbPassword),
    hasInstanceBackupPassphrase: Boolean(row.instanceBackupPassphrase),
  }
}

function exportChannel(row: ExportNotificationChannelRow) {
  let rawConfig: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.config) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawConfig = parsed as Record<string, unknown>
    }
  } catch {
    rawConfig = {}
  }
  let config: Record<string, unknown>
  if (row.type === 'email') {
    const { password: _password, ...rest } = rawConfig
    config = { ...rest, hasPassword: Boolean(_password) }
  } else {
    config = {
      ...rawConfig,
      ...(typeof rawConfig.url === 'string'
        ? { url: redactExportUrl(rawConfig.url) }
        : {}),
      ...(typeof rawConfig.headersRaw === 'string'
        ? { headersRaw: redactExportHeaderSetting(rawConfig.headersRaw) }
        : {}),
      ...(typeof rawConfig.bodyTemplate === 'string'
        ? { bodyTemplate: redactExportBody(rawConfig.bodyTemplate) }
        : {}),
    }
  }
  let events: string[] = []
  try {
    const parsed = JSON.parse(row.events) as unknown
    if (Array.isArray(parsed)) events = parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    events = []
  }
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    enabled: Boolean(row.enabled),
    config,
    events,
    lastError: row.lastError ?? null,
  }
}

/** Pure snapshot builder — used by tests with fake rows (no DB). */
export function buildConfigExport(input: ConfigExportInput): ConfigExportSnapshot {
  const exportedAt = (input.exportedAt ?? new Date()).toISOString()
  return {
    metadata: {
      exportedAt,
      version: input.version ?? APP_VERSION,
    },
    servers: input.servers.map(exportServer),
    sshKeys: input.sshKeys.map(exportSshKey),
    s3Profiles: input.s3Profiles.map(exportS3),
    gitRepos: (input.gitRepos ?? []).map(exportGitRepo),
    backupConfigs: input.backupConfigs.map(exportBackup),
    settings: exportSettingsMap(input.settings),
    notificationChannels: (input.notificationChannels ?? []).map(exportChannel),
  }
}

export async function loadConfigExport(): Promise<ConfigExportSnapshot> {
  const [serverRows, sshKeyRows, s3Rows, gitRows, backupRows, settingRows, channelRows] =
    await Promise.all([
      db.select().from(servers),
      db.select().from(sshKeys),
      db.select().from(s3Profiles),
      db.select().from(gitRepos),
      db.select().from(backupConfigs),
      db.select().from(settings),
      db.select().from(notificationChannels),
    ])

  return buildConfigExport({
    servers: serverRows,
    sshKeys: sshKeyRows,
    s3Profiles: s3Rows,
    gitRepos: gitRows,
    backupConfigs: backupRows,
    settings: settingRows,
    notificationChannels: channelRows,
  })
}
