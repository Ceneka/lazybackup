import type { SchedulerStatus } from '@/lib/recovery/pause'
import { diskSpaceLevel, formatDiskBytes } from '@/lib/maintenance/disk-plan'
import {
  latestFixedVersion,
  worstAdvisorySeverity,
  type SecurityAdvisory,
} from '@/lib/version/advisories'

export type StatusSeverity = 'ok' | 'info' | 'warn' | 'critical'

export type StatusCheck = {
  id: string
  severity: StatusSeverity
  title: string
  detail: string
  href?: string
  /** Action-oriented link text; falls back to a severity-based label in the UI. */
  linkLabel?: string
}

export type StatusSnapshot = {
  auth: {
    authEnabled: boolean
    authSetupCompleted: boolean
    hasPassword: boolean
    passkeyCount: number
  }
  encryption: {
    configured: boolean
    needsExportAck: boolean
    encryptionInUse: boolean
    keyCount: number
    recoveryRecipientCount: number
    activeKeyExportAcknowledged: boolean
    compromisedKeyCount: number
  }
  instanceBackup: {
    configCount: number
    enabledCount: number
    withPassphraseCount: number
    lastSuccessAgeDays: number | null
  }
  notifications: {
    failureWebhookConfigured: boolean
  }
  apiTokens: {
    activeCount: number
    remoteExecCount: number
  }
  backups: {
    total: number
    enabled: number
    encryptedOrPeerCount: number
    failedLast24h: number
    overdueSchedules: Array<{ id: string; name: string }>
  }
  restores: {
    /** Days since the last successful restore; null when never restored. */
    lastSuccessAgeDays: number | null
  }
  /** Per-backup restore tests (scheduled opt-in). */
  restoreTests?: {
    /** Enabled backups with an interval configured. */
    scheduledConfigs: number
    /** Backups whose latest finished restore test failed. */
    failedConfigs: Array<{ id: string; name: string; summary: string | null }>
    /** Scheduled backups whose latest restore test could not run here. */
    unavailableConfigs: Array<{ id: string; name: string; reason: string }>
    /** Days since the last successful restore test; null when never. */
    lastSuccessAgeDays: number | null
  }
  /** Startup and recovery-pause state. */
  scheduler?: SchedulerStatus
  /** Backups whose chunk garbage collection keeps being skipped. */
  chunkGcSkips?: Array<{ id: string; name: string; count: number; since: string; reason: string }>
  dedupVerify?: {
    dedupConfigCount: number
    /** Configs whose latest finished verification ended `problems`. */
    problemConfigs: Array<{ id: string; name: string }>
    /** Dedup configs older than 30 days that were never checked. */
    uncheckedConfigs: Array<{ id: string; name: string }>
    schedulingOff: boolean
  }
  servers: {
    total: number
    passwordOnlyCount: number
  }
  cookieSecure: boolean
  /** Free/total bytes for the backup storage root and the host temp dir. */
  disk?: {
    storage: { path: string; freeBytes: number | null; totalBytes: number }
    tmp: { path: string; freeBytes: number | null; totalBytes: number }
  }
  /** Optional GitHub latest vs running version — info only unless an advisory affects it. */
  update?: {
    available: boolean
    latest: string | null
    htmlUrl: string | null
    current?: string | null
    /** Advisories whose affected range includes the running version. */
    advisories?: SecurityAdvisory[]
  }
}

export type StatusSummary = {
  overall: 'critical' | 'warn' | 'ok'
  criticalCount: number
  warnCount: number
  okCount: number
  infoCount: number
  headline: string
}

const INSTANCE_STALE_DAYS = 7
/** A restore older than this no longer proves the current backups work. */
const RESTORE_STALE_DAYS = 90

/** Build operator-facing safety checks from a gathered snapshot. */
export function buildStatusChecks(s: StatusSnapshot): StatusCheck[] {
  const checks: StatusCheck[] = []

  // --- Nothing runs by itself ---
  if (s.scheduler?.startup.status === 'failed') {
    checks.push({
      id: 'startup-failed',
      severity: 'critical',
      title: 'LazyBackup did not finish starting',
      detail: `Scheduled backups may not run. Fix the cause and restart it. Reason: ${s.scheduler.startup.error ?? 'see the server log'}`,
    })
  }
  if (s.scheduler?.paused) {
    checks.push({
      id: 'schedules-paused',
      severity: 'critical',
      title: 'Schedules are paused after a recovery',
      detail:
        'This instance was recovered from a backup and runs nothing by itself. Make sure the original instance is off, then use Resume schedules (the banner on every page, POST /api/scheduler/resume, or MCP resume_schedules).',
    })
  }

  // --- Auth ---
  if (!s.auth.authEnabled) {
    checks.push({
      id: 'auth-open',
      severity: 'critical',
      title: 'Dashboard is unlocked',
      detail:
        'Anyone who can reach this URL can manage backups and secrets. Set an app password or register a passkey.',
      href: '/settings?tab=security#app-password',
    })
  } else {
    if (s.auth.hasPassword && s.auth.passkeyCount > 0) {
      checks.push({
        id: 'auth-password-and-passkey',
        severity: 'ok',
        title: 'Password and passkey protect login',
        detail: `${s.auth.passkeyCount} passkey${s.auth.passkeyCount === 1 ? '' : 's'} registered alongside the app password.`,
        href: '/settings?tab=security#app-password',
      })
    } else if (s.auth.passkeyCount > 0) {
      checks.push({
        id: 'auth-passkey-only',
        severity: 'ok',
        title: 'Passkey login enabled',
        detail: `${s.auth.passkeyCount} passkey${s.auth.passkeyCount === 1 ? '' : 's'} — consider adding a password as a fallback.`,
        href: '/settings?tab=security#app-password',
      })
    } else {
      checks.push({
        id: 'auth-password-only',
        severity: 'info',
        title: 'App password protects login',
        detail: 'A passkey adds phishing-resistant unlock on this device.',
        href: '/settings?tab=security#app-password',
      })
    }
  }

  if (s.auth.authEnabled && !s.cookieSecure) {
    checks.push({
      id: 'auth-cookie-insecure',
      severity: 'info',
      title: 'Session cookie is not marked Secure',
      detail:
        'Fine on a trusted LAN. Set AUTH_COOKIE_SECURE=true when serving over HTTPS.',
      href: '/settings?tab=security#app-password',
    })
  }

  // --- Encryption ---
  if (s.encryption.encryptionInUse && !s.encryption.configured) {
    checks.push({
      id: 'encryption-missing',
      severity: 'critical',
      title: 'Encrypted backups need an age key',
      detail:
        'Some backups encrypt or use Bro Space, but no active age key is configured.',
      href: '/settings?tab=encryption',
    })
  } else if (s.encryption.configured) {
    if (s.encryption.needsExportAck) {
      checks.push({
        id: 'encryption-export',
        severity: 'warn',
        title: 'Active age key not marked as exported',
        detail:
          'Encrypted or Bro backups are in use. Export the private key and confirm you saved an offline copy.',
        href: '/settings?tab=encryption',
      })
    } else if (s.encryption.activeKeyExportAcknowledged) {
      checks.push({
        id: 'encryption-export-ok',
        severity: 'ok',
        title: 'Active age key export acknowledged',
        detail: `${s.encryption.keyCount} key${s.encryption.keyCount === 1 ? '' : 's'} in the vault.`,
        href: '/settings?tab=encryption',
      })
    } else if (!s.encryption.encryptionInUse) {
      checks.push({
        id: 'encryption-ready',
        severity: 'ok',
        title: 'Age key ready (not used yet)',
        detail: 'No encrypted or Bro backups are configured yet.',
        href: '/settings?tab=encryption',
      })
    }

    if (s.encryption.encryptionInUse && s.encryption.recoveryRecipientCount === 0) {
      checks.push({
        id: 'encryption-recovery',
        severity: 'warn',
        title: 'No recovery recipients',
        detail:
          'Add an offline age1… recipient so ciphertext can still be unlocked if this instance is lost.',
        href: '/settings?tab=encryption',
      })
    } else if (s.encryption.recoveryRecipientCount > 0) {
      checks.push({
        id: 'encryption-recovery-ok',
        severity: 'ok',
        title: 'Recovery recipients configured',
        detail: `${s.encryption.recoveryRecipientCount} extra public recipient${s.encryption.recoveryRecipientCount === 1 ? '' : 's'} on every encrypt.`,
        href: '/settings?tab=encryption',
      })
    }

    if (s.encryption.compromisedKeyCount > 0) {
      checks.push({
        id: 'encryption-compromised',
        severity: 'info',
        title: 'Compromised keys retained for decrypt',
        detail: `${s.encryption.compromisedKeyCount} marked compromised — kept so old artifacts can still restore.`,
        href: '/settings?tab=encryption',
      })
    }
  } else if (s.backups.enabled > 0) {
    checks.push({
      id: 'encryption-optional',
      severity: 'info',
      title: 'Backups are not age-encrypted',
      detail: 'Optional — enable encryption per backup or use Bro Space for ciphertext at rest.',
      href: '/settings?tab=encryption',
    })
  }

  // --- Instance meta-backup ---
  if (s.instanceBackup.configCount === 0) {
    checks.push({
      id: 'instance-backup-missing',
      severity: 'warn',
      title: 'LazyBackup data is not backed up',
      detail:
        'Create an instance backup so SQLite, age keys, and SSH keys can be recovered if this host dies.',
      href: '/backups/new?source=lazybackup_instance',
      linkLabel: 'Create instance backup',
    })
  } else {
    if (s.instanceBackup.enabledCount === 0) {
      checks.push({
        id: 'instance-backup-disabled',
        severity: 'warn',
        title: 'Instance backup exists but is disabled',
        detail: `${s.instanceBackup.configCount} config${s.instanceBackup.configCount === 1 ? '' : 's'} — enable scheduling or run manually.`,
        href: '/backups',
      })
    } else if (
      s.instanceBackup.lastSuccessAgeDays === null
    ) {
      checks.push({
        id: 'instance-backup-never',
        severity: 'warn',
        title: 'Instance backup has never succeeded',
        detail: 'Run the LazyBackup instance job once to verify it lands correctly.',
        href: '/backups',
      })
    } else if (s.instanceBackup.lastSuccessAgeDays > INSTANCE_STALE_DAYS) {
      checks.push({
        id: 'instance-backup-stale',
        severity: 'warn',
        title: 'Instance backup is stale',
        detail: `Last success was ${s.instanceBackup.lastSuccessAgeDays} days ago (threshold ${INSTANCE_STALE_DAYS} days).`,
        href: '/backups',
      })
    } else {
      checks.push({
        id: 'instance-backup-ok',
        severity: 'ok',
        title: 'Instance backup is recent',
        detail: `Last success ${s.instanceBackup.lastSuccessAgeDays === 0 ? 'today' : `${s.instanceBackup.lastSuccessAgeDays} day${s.instanceBackup.lastSuccessAgeDays === 1 ? '' : 's'} ago`}.`,
        href: '/backups',
      })
    }

    if (
      s.instanceBackup.enabledCount > 0 &&
      s.instanceBackup.withPassphraseCount === 0
    ) {
      checks.push({
        id: 'instance-backup-passphrase',
        severity: 'info',
        title: 'Instance archive has no passphrase wrap',
        detail:
          'OK on a trusted destination. Add a passphrase if the archive lands on shared or remote storage.',
        href: '/backups',
      })
    } else if (s.instanceBackup.withPassphraseCount > 0) {
      checks.push({
        id: 'instance-backup-passphrase-ok',
        severity: 'ok',
        title: 'Instance archive passphrase wrap enabled',
        detail: 'The meta-backup tarball is wrapped with an age passphrase.',
        href: '/backups',
      })
    }
  }

  // --- Notifications ---
  if (s.backups.enabled > 0 && !s.notifications.failureWebhookConfigured) {
    checks.push({
      id: 'webhook-missing',
      severity: 'info',
      title: 'No failure webhook',
      detail: 'Optional — get notified when a scheduled backup fails.',
      href: '/settings?tab=notifications#failure-webhook',
    })
  } else if (s.notifications.failureWebhookConfigured) {
    checks.push({
      id: 'webhook-ok',
      severity: 'ok',
      title: 'Failure webhook configured',
      detail: 'Failed backups can notify Discord, Telegram, ntfy, or any HTTP endpoint.',
      href: '/settings?tab=notifications#failure-webhook',
      linkLabel: 'Manage notifications',
    })
  }

  // --- Missed schedules ---
  if (s.backups.overdueSchedules.length > 0) {
    const listed = s.backups.overdueSchedules.slice(0, 5)
    const extra = s.backups.overdueSchedules.length - listed.length
    const names = listed.map((j) => j.name).join(', ')
    checks.push({
      id: 'schedules-overdue',
      severity: 'warn',
      title:
        s.backups.overdueSchedules.length === 1
          ? 'Scheduled backup is overdue'
          : 'Scheduled backups are overdue',
      detail:
        extra > 0
          ? `${names}, and ${extra} more — no successful run since the schedule expected one, or a run that seems stuck.`
          : `${names} — no successful run since the schedule expected one, or a run that seems stuck.`,
      href:
        s.backups.overdueSchedules.length === 1
          ? `/backups/${s.backups.overdueSchedules[0].id}`
          : '/backups',
      linkLabel: 'Review backups',
    })
  }

  // --- Recent failures ---
  if (s.backups.failedLast24h > 0) {
    checks.push({
      id: 'backups-failed-24h',
      severity: 'warn',
      title: 'Recent backup failures',
      detail: `${s.backups.failedLast24h} failed run${s.backups.failedLast24h === 1 ? '' : 's'} in the last 24 hours.`,
      href: '/history?status=failed',
      linkLabel: 'See failures',
    })
  } else if (s.backups.enabled > 0) {
    checks.push({
      id: 'backups-healthy-24h',
      severity: 'ok',
      title: 'No failures in the last 24 hours',
      detail: `${s.backups.enabled} enabled backup${s.backups.enabled === 1 ? '' : 's'}.`,
      href: '/history',
      linkLabel: 'View history',
    })
  }

  // --- Restore confidence (informational: never a failure) ---
  const manualRestoreAge = s.restores.lastSuccessAgeDays
  const restoreTestAge = s.restoreTests?.lastSuccessAgeDays ?? null
  const effectiveRestoreAge =
    manualRestoreAge == null
      ? restoreTestAge
      : restoreTestAge == null
        ? manualRestoreAge
        : Math.min(manualRestoreAge, restoreTestAge)
  if (effectiveRestoreAge === null) {
    checks.push({
      id: 'restore-untested',
      severity: 'warn',
      title: 'Backups have never been restore-tested',
      detail:
        'A backup you never restored is only a guess. Restore a recent run to a scratch path or enable a restore test on the backup to verify it.',
      href: '/history',
      linkLabel: 'Pick a run to restore',
    })
  } else if (effectiveRestoreAge > RESTORE_STALE_DAYS) {
    checks.push({
      id: 'restore-stale',
      severity: 'warn',
      title: 'Last successful restore is old',
      detail: `The last restore (manual or restore test) succeeded ${effectiveRestoreAge} days ago (threshold ${RESTORE_STALE_DAYS}). Restore a recent run to a scratch path or run a restore test to re-check it.`,
      href: '/history',
      linkLabel: 'Pick a run to restore',
    })
  } else {
    const sourceNote =
      manualRestoreAge == null && restoreTestAge != null
        ? 'A restore test succeeded'
        : restoreTestAge != null &&
            manualRestoreAge != null &&
            restoreTestAge < manualRestoreAge
          ? 'A restore test succeeded'
          : 'A restore succeeded'
    checks.push({
      id: 'restore-tested',
      severity: 'ok',
      title: 'Restore tested recently',
      detail:
        effectiveRestoreAge === 0
          ? `${sourceNote} today.`
          : `${sourceNote} ${effectiveRestoreAge} day${effectiveRestoreAge === 1 ? '' : 's'} ago.`,
      href: '/history',
      linkLabel: 'View restores',
    })
  }

  // --- Restore test failures / unavailable scheduled tests ---
  if (s.restoreTests) {
    if (s.restoreTests.failedConfigs.length > 0) {
      const listed = s.restoreTests.failedConfigs.slice(0, 5)
      const extra = s.restoreTests.failedConfigs.length - listed.length
      const names = listed.map((c) => c.name).join(', ')
      const firstSummary = listed[0]?.summary ? ` — ${listed[0].summary}` : ''
      checks.push({
        id: 'restore-test-failed',
        severity: 'warn',
        title:
          s.restoreTests.failedConfigs.length === 1
            ? 'Restore test failed'
            : 'Restore tests failed',
        detail:
          (extra > 0
            ? `${names}, and ${extra} more failed a restore test.`
            : `${names} failed a restore test.`) + firstSummary,
        href:
          s.restoreTests.failedConfigs.length === 1
            ? `/backups/${s.restoreTests.failedConfigs[0].id}`
            : '/backups',
        linkLabel: 'Review backup',
      })
    }
    if (s.restoreTests.unavailableConfigs.length > 0) {
      const listed = s.restoreTests.unavailableConfigs.slice(0, 5)
      const extra = s.restoreTests.unavailableConfigs.length - listed.length
      const names = listed.map((c) => c.name).join(', ')
      const firstReason = listed[0]?.reason ? ` — ${listed[0].reason}` : ''
      checks.push({
        id: 'restore-test-unavailable',
        severity: 'warn',
        title: 'Scheduled restore test cannot run here',
        detail:
          (extra > 0
            ? `${names}, and ${extra} more could not run their restore test.`
            : `${names} could not run its restore test.`) + firstReason,
        href:
          s.restoreTests.unavailableConfigs.length === 1
            ? `/backups/${s.restoreTests.unavailableConfigs[0].id}`
            : '/backups',
        linkLabel: 'Review backup',
      })
    } else if (
      s.restoreTests.scheduledConfigs > 0 &&
      s.restoreTests.failedConfigs.length === 0
    ) {
      checks.push({
        id: 'restore-test-ok',
        severity: 'ok',
        title: 'Restore tests passing',
        detail: `${s.restoreTests.scheduledConfigs} backup${s.restoreTests.scheduledConfigs === 1 ? '' : 's'} with scheduled restore tests have no recent failures.`,
        href: '/backups',
      })
    }
  }

  // --- Deduplicated storage verification ---
  {
    const dedupVerify = s.dedupVerify
    if (dedupVerify && dedupVerify.dedupConfigCount > 0) {
      if (dedupVerify.problemConfigs.length > 0) {
        const listed = dedupVerify.problemConfigs.slice(0, 5)
        const extra = dedupVerify.problemConfigs.length - listed.length
        const names = listed.map((c) => c.name).join(', ')
        checks.push({
          id: 'dedup-verify-problems',
          severity: 'critical',
          title: 'Backup verification found problems',
          detail:
            extra > 0
              ? `${names}, and ${extra} more — the latest deduplicated storage check found damaged data. Restores may fail until it is repaired or the next backup re-uploads the missing data.`
              : `${names} — the latest deduplicated storage check found damaged data. Restores may fail until it is repaired or the next backup re-uploads the missing data.`,
          href:
            dedupVerify.problemConfigs.length === 1
              ? `/backups/${dedupVerify.problemConfigs[0].id}`
              : '/backups',
          linkLabel: 'Review verification',
        })
      } else if (
        dedupVerify.schedulingOff &&
        dedupVerify.uncheckedConfigs.length > 0
      ) {
        const listed = dedupVerify.uncheckedConfigs.slice(0, 5)
        const extra = dedupVerify.uncheckedConfigs.length - listed.length
        const names = listed.map((c) => c.name).join(', ')
        checks.push({
          id: 'dedup-verify-never',
          severity: 'warn',
          title: 'Deduplicated storage has never been verified',
          detail:
            extra > 0
              ? `${names}, and ${extra} more — older than 30 days with no completed check and automatic verification is off. Run a quick check from the backup page or set an interval in Data & maintenance.`
              : `${names} — older than 30 days with no completed check and automatic verification is off. Run a quick check from the backup page or set an interval in Data & maintenance.`,
          href: '/settings?tab=maintenance#maintenance',
          linkLabel: 'Review maintenance',
        })
      } else {
        checks.push({
          id: 'dedup-verify-ok',
          severity: 'ok',
          title: 'Deduplicated storage verified',
          detail: `Latest verification checks found no problems in ${dedupVerify.dedupConfigCount} deduplicated backup${dedupVerify.dedupConfigCount === 1 ? '' : 's'}.`,
          href: '/backups',
        })
      }
    }
  }

  // --- Deduplicated storage: space never reclaimed ---
  if (s.chunkGcSkips && s.chunkGcSkips.length > 0) {
    const [first] = s.chunkGcSkips
    const extra = s.chunkGcSkips.length - 1
    checks.push({
      id: 'dedup-gc-skipped',
      severity: 'warn',
      title: 'Deduplicated storage is not freeing space',
      detail:
        `${first.name}${extra > 0 ? ` (and ${extra} more)` : ''} — cleanup was skipped on the last ${first.count} runs, since ${first.since.slice(0, 10)}. ` +
        `Backups still work, but the destination keeps growing. Reason: ${first.reason}`,
      href: extra === 0 ? `/backups/${first.id}` : '/backups',
      linkLabel: extra === 0 ? 'Review backup' : 'Review backups',
    })
  }

  // --- Disk space ---
  if (s.disk) {
    const storage = s.disk.storage
    if (storage.freeBytes != null) {
      const level = diskSpaceLevel(storage.freeBytes, storage.totalBytes)
      const free = formatDiskBytes(storage.freeBytes)
      const total = storage.totalBytes > 0 ? formatDiskBytes(storage.totalBytes) : null
      const share =
        storage.totalBytes > 0
          ? `${Math.max(0, Math.round((storage.freeBytes / storage.totalBytes) * 100))}% of ${total}`
          : `${free} free`
      const path = storage.path
      if (level === 'critical') {
        checks.push({
          id: 'storage-disk-critical',
          severity: 'critical',
          title: 'Backup storage is almost full',
          detail: `${path} has only ${free} free (${share}). Backups will start failing; free space or lower history retention.`,
          href: '/settings?tab=maintenance#maintenance',
          linkLabel: 'Review maintenance',
        })
      } else if (level === 'warn') {
        checks.push({
          id: 'storage-disk-low',
          severity: 'warn',
          title: 'Backup storage is running low',
          detail: `${path} has ${free} free (${share}). Clean up old runs or enlarge the volume.`,
          href: '/settings?tab=maintenance#maintenance',
          linkLabel: 'Review maintenance',
        })
      } else {
        checks.push({
          id: 'storage-disk-ok',
          severity: 'ok',
          title: 'Backup storage has room',
          detail: `${free} free on ${path}${total ? ` (${share})` : ''}.`,
          href: '/settings?tab=maintenance#maintenance',
        })
      }
    }

    const tmp = s.disk.tmp
    if (tmp.freeBytes != null) {
      const level = diskSpaceLevel(tmp.freeBytes, tmp.totalBytes)
      if (level !== 'ok') {
        const free = formatDiskBytes(tmp.freeBytes)
        checks.push({
          id: 'tmp-disk-low',
          severity: level === 'critical' ? 'critical' : 'warn',
          title:
            level === 'critical'
              ? 'Host temp directory is almost full'
              : 'Host temp directory is running low',
          detail: `${tmp.path} has ${free} free. Non-deduplicated archives, local SQLite snapshots and relayed transfers stage here first (deduplicated runs only keep a few packs); set TMPDIR to move it.`,
          href: '/settings?tab=maintenance#maintenance',
        })
      }
    }
  }

  // --- Servers ---
  if (s.servers.passwordOnlyCount > 0) {
    checks.push({
      id: 'servers-password-only',
      severity: 'warn',
      title: 'Servers using password-only SSH',
      detail: `${s.servers.passwordOnlyCount} ${s.servers.passwordOnlyCount === 1 ? 'server lacks' : 'servers lack'} an SSH key — path transfers need a key on each endpoint.`,
      href: '/servers',
    })
  } else if (s.servers.total > 0) {
    checks.push({
      id: 'servers-keys-ok',
      severity: 'ok',
      title: 'Servers use SSH key auth',
      detail: `${s.servers.total} configured server${s.servers.total === 1 ? '' : 's'}.`,
      href: '/servers',
    })
  }

  // --- API tokens ---
  if (s.apiTokens.remoteExecCount > 0) {
    checks.push({
      id: 'tokens-remote-exec',
      severity: 'info',
      title: 'API tokens with remote_exec',
      detail: `${s.apiTokens.remoteExecCount} active token${s.apiTokens.remoteExecCount === 1 ? '' : 's'} can run remote shell commands or authorize SSH keys — treat like root SSH.`,
      href: '/settings?tab=api',
    })
  } else if (s.apiTokens.activeCount > 0) {
    checks.push({
      id: 'tokens-ok',
      severity: 'ok',
      title: 'API tokens without remote_exec',
      detail: `${s.apiTokens.activeCount} active token${s.apiTokens.activeCount === 1 ? '' : 's'} for MCP/agents.`,
      href: '/settings?tab=api',
    })
  }

  const advisories = s.update?.advisories ?? []
  if (advisories.length > 0) {
    const severity = worstAdvisorySeverity(advisories)
    const isCritical = severity === 'high' || severity === 'critical'
    const currentLabel = s.update?.current ? `v${s.update.current}` : 'This build'
    const fixed = latestFixedVersion(advisories)
    const primary = advisories[0]
    const summary =
      advisories.length > 1
        ? `${primary.summary} (+${advisories.length - 1} more advisory${advisories.length === 2 ? '' : 'ies'})`
        : primary.summary
    checks.push({
      id: 'app-security-advisory',
      severity: isCritical ? 'critical' : 'warn',
      title: isCritical ? 'Security update required' : 'Security update recommended',
      detail: `${currentLabel} is affected by ${summary}${fixed ? ` — update to v${fixed}` : ''}.`,
      href: primary.url || s.update?.htmlUrl || undefined,
      linkLabel: 'Read advisory',
    })
  } else if (s.update?.available && s.update.htmlUrl) {
    const latestLabel = s.update.latest ? `v${s.update.latest}` : 'a newer release'
    const currentLabel = s.update.current ? `v${s.update.current}` : 'this build'
    checks.push({
      id: 'app-update',
      severity: 'info',
      title: 'Update available',
      detail: `Running ${currentLabel}; latest is ${latestLabel}.`,
      href: s.update.htmlUrl,
      linkLabel: 'View release',
    })
  }

  return checks
}

export function summarizeStatusChecks(checks: StatusCheck[]): StatusSummary {
  const criticalCount = checks.filter((c) => c.severity === 'critical').length
  const warnCount = checks.filter((c) => c.severity === 'warn').length
  const okCount = checks.filter((c) => c.severity === 'ok').length
  const infoCount = checks.filter((c) => c.severity === 'info').length

  let overall: StatusSummary['overall'] = 'ok'
  let headline = 'Looking good'
  if (criticalCount > 0) {
    overall = 'critical'
    headline =
      criticalCount === 1
        ? '1 critical issue needs attention'
        : `${criticalCount} critical issues need attention`
  } else if (warnCount > 0) {
    overall = 'warn'
    headline =
      warnCount === 1 ? '1 warning to review' : `${warnCount} warnings to review`
  } else if (infoCount > 0 && okCount === 0) {
    headline = 'A few optional improvements'
  }

  return { overall, criticalCount, warnCount, okCount, infoCount, headline }
}
