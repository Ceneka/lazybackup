import { normalizeS3Prefix } from '@/lib/backup/destination';
import { dedupDestinationPathIssue } from '@/lib/dedup/destination-path';
import {
  INSTANCE_PASSPHRASE_REQUIRED_MESSAGE,
  instanceBackupNeedsPassphrase,
} from '@/lib/backup/instance-passphrase';
import type { BackupConfigWithEndpoints } from '@/lib/backup/index';
import { assertLocalDestinationPath, expandLocalPath } from '@/lib/backup/local-paths';
import {
  buildRemoteDestWritableCommand,
  buildRemotePathKindCommand,
  buildRemoteSourceReadableCommand,
  lastRemoteOutputLines,
  parseRemotePathKind,
  REMOTE_SOURCE_MISSING_EXIT,
} from '@/lib/backup/remote-path-probe';
import { findPathOverlap, overlapExcludeLog } from '@/lib/backup/path-overlap';
import { hasIncludePathLines, parseIncludePaths } from '@/lib/backup/include-paths';
import {
  checkIncludePaths,
  evaluateIncludePathsProbe,
  type IncludePathsRemoteExec,
} from '@/lib/backup/include-paths-guard';
import {
  connectionFromConfig,
  testDatabaseConnectionLocal,
  testDatabaseConnectionRemote,
} from '@/lib/database';
import { testS3Connection, type S3ProfileConfig } from '@/lib/s3';
import { missingEncryptionKeyMessage } from '@/lib/crypto/encryption-key-message';
import {
  assertLocalDockerAvailable,
  listLocalDockerVolumes,
} from '@/lib/docker/volumes';
import {
  createLocalDockerRunner,
  createSshDockerRunner,
  listRunningContainersUsingVolume,
} from '@/lib/docker/stop-containers';
import { databaseVolumeHint } from '@/lib/docker/database-image';
import { detectRunningInContainer } from '@/lib/backup/container-env';
import { localSourceNotAccessibleMessage } from '@/lib/backup/container-env-text';
import { connectToServer, testServerBackupCapabilities } from '@/lib/ssh';
import {
  probeLocalRsyncCapabilities,
  probeRemoteRsyncCapabilities,
  rsyncMetadataCapabilityProblem,
} from '@/lib/ssh/rsync';
import { probeGnuRemoteTools } from '@/lib/backup/incremental-path-source';
import { probeSourceCanReachDest } from '@/lib/ssh/ephemeral';
import { CronJob } from 'cron';
import * as fs from 'fs/promises';

export type ValidateCheckStatus = 'pass' | 'fail' | 'warn';

export type ValidateCheck = {
  id: string;
  label: string;
  status: ValidateCheckStatus;
  message: string;
};

export type ValidateBackupResult = {
  ok: boolean;
  checks: ValidateCheck[];
};

export type StoredValidation = {
  ok: boolean;
  at: string;
  checks: ValidateCheck[];
};

export function parseStoredValidationChecks(raw: string | null | undefined): ValidateCheck[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ValidateCheck[]) : [];
  } catch {
    return [];
  }
}

/** Shape stored validation columns for API responses. */
export function formatLastValidation(config: {
  lastValidatedAt?: Date | null;
  lastValidationOk?: boolean | null;
  lastValidationChecks?: string | null;
}): StoredValidation | null {
  if (!config.lastValidatedAt) return null;
  return {
    ok: Boolean(config.lastValidationOk),
    at:
      config.lastValidatedAt instanceof Date
        ? config.lastValidatedAt.toISOString()
        : new Date(config.lastValidatedAt).toISOString(),
    checks: parseStoredValidationChecks(config.lastValidationChecks),
  };
}

/** Replace raw validation columns with a nested `lastValidation` object. */
export function attachLastValidation<T extends Record<string, unknown>>(config: T) {
  const lastValidation = formatLastValidation({
    lastValidatedAt: config.lastValidatedAt as Date | null | undefined,
    lastValidationOk: config.lastValidationOk as boolean | null | undefined,
    lastValidationChecks: config.lastValidationChecks as string | null | undefined,
  });
  const copy = { ...config } as Record<string, unknown>;
  delete copy.lastValidatedAt;
  delete copy.lastValidationOk;
  delete copy.lastValidationChecks;
  copy.lastValidation = lastValidation;
  return copy as T & { lastValidation: StoredValidation | null };
}

function toS3ProfileConfig(row: {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean | null;
  allowPrivateEndpoint?: boolean | null;
}): S3ProfileConfig {
  return {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.accessKeyId,
    secretAccessKey: row.secretAccessKey,
    forcePathStyle: row.forcePathStyle ?? true,
    allowPrivateEndpoint: row.allowPrivateEndpoint ?? false,
  };
}

function normalizeServer(server: NonNullable<BackupConfigWithEndpoints['server']>) {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

function push(
  checks: ValidateCheck[],
  id: string,
  label: string,
  status: ValidateCheckStatus,
  message: string
) {
  checks.push({ id, label, status, message });
}

async function validateIncludePaths(
  config: BackupConfigWithEndpoints,
  sourceKind: 'local' | 'server',
  checks: ValidateCheck[],
  remoteExec?: IncludePathsRemoteExec
): Promise<void> {
  if (config.sourceType && config.sourceType !== 'path') return;
  if (!hasIncludePathLines(config.includePaths)) return;
  let paths: string[];
  try {
    paths = parseIncludePaths(config.includePaths, config.sourcePath);
  } catch (error) {
    push(
      checks,
      'include-paths',
      'Only these folders',
      'fail',
      error instanceof Error ? error.message : 'Invalid include paths'
    );
    return;
  }
  if (paths.length === 0) return;
  const result = await checkIncludePaths({
    sourceKind,
    sourcePath: config.sourcePath,
    includePaths: paths,
    remoteExec,
  });
  const verdict = evaluateIncludePathsProbe(result, {
    allowEmptySource: Boolean(config.allowEmptySource),
  });
  if (verdict.error) {
    push(checks, 'include-paths', 'Only these folders', 'fail', verdict.error);
  } else if (verdict.warning) {
    push(checks, 'include-paths', 'Only these folders', 'warn', verdict.warning);
  } else {
    const shown = paths.slice(0, 10).join(', ');
    const rest = paths.length - 10;
    push(
      checks,
      'include-paths',
      'Only these folders',
      'pass',
      `All selected paths exist: ${shown}${rest > 0 ? ` and ${rest} more` : ''}`
    );
  }
}

/** Injectable seams for tests (no SSH/probes against real hosts). */
export type ValidateBackupDeps = {
  testServerBackupCapabilities: typeof testServerBackupCapabilities;
  connectToServer: typeof connectToServer;
  probeSourceCanReachDest: typeof probeSourceCanReachDest;
  /** Test seam: whether LazyBackup runs inside a container. */
  detectContainer?: () => Promise<boolean>;
};

const defaultValidateDeps: ValidateBackupDeps = {
  testServerBackupCapabilities,
  connectToServer,
  probeSourceCanReachDest,
  detectContainer: detectRunningInContainer,
};

/**
 * Probe the destination endpoint (local writability, SSH capabilities + dir,
 * S3 bucket, Bro peer status). Shared by normal backups and linked copies,
 * whose only transfer target is their destination.
 */
async function validateDestination(
  config: BackupConfigWithEndpoints,
  deps: ValidateBackupDeps,
  checks: ValidateCheck[]
): Promise<void> {
  const destinationKind = config.destinationKind || 'local';

  if (destinationKind === 'local') {
    try {
      const dest = assertLocalDestinationPath(config.destinationPath);
      await fs.mkdir(dest, { recursive: true });
      await fs.access(dest);
      push(checks, 'dest-local', 'Local destination', 'pass', `Writable: ${dest}`);
    } catch (error) {
      push(
        checks,
        'dest-local',
        'Local destination',
        'fail',
        error instanceof Error ? error.message : 'Cannot write local destination'
      );
    }
  }

  if (destinationKind === 'server' && config.destinationServer) {
    const result = await deps.testServerBackupCapabilities(
      normalizeServer(config.destinationServer)
    );
    if (!result.success) {
      push(
        checks,
        'dest-ssh',
        'Destination SSH',
        'fail',
        result.message || 'Could not connect to destination server'
      );
    } else if (!result.rsyncAvailable && !result.scpAvailable) {
      push(
        checks,
        'dest-ssh',
        'Destination SSH',
        'fail',
        result.message || 'No rsync or scp available on destination path'
      );
    } else {
      push(
        checks,
        'dest-ssh',
        'Destination SSH',
        result.rsyncAvailable ? 'pass' : 'warn',
        result.message || 'Connected'
      );
    }

    if (result.success) {
      const ssh = await deps.connectToServer(normalizeServer(config.destinationServer)).catch(
        () => null
      );
      if (ssh) {
        try {
          const destPath = config.destinationPath.replace(/\/+$/, '') || config.destinationPath;
          const probe = await ssh.execCommand(buildRemoteDestWritableCommand(destPath));
          if (probe.code === 0) {
            push(
              checks,
              'dest-remote-path',
              'Destination path on server',
              'pass',
              `Path exists or parent is writable: ${destPath}`
            );
          } else {
            push(
              checks,
              'dest-remote-path',
              'Destination path on server',
              'warn',
              `Could not verify writability of ${destPath} (may still work if mkdir succeeds at run time)`
            );
          }
        } finally {
          ssh.dispose();
        }
      }
    }
  }

  if (destinationKind === 's3' && config.destinationS3Profile) {
    try {
      await testS3Connection(toS3ProfileConfig(config.destinationS3Profile));
      const prefix = normalizeS3Prefix(config.destinationPath);
      push(
        checks,
        'dest-s3',
        'Destination S3',
        'pass',
        `Connection OK (prefix: ${prefix || '(bucket root)'})`
      );
    } catch (error) {
      push(
        checks,
        'dest-s3',
        'Destination S3',
        'fail',
        error instanceof Error ? error.message : 'S3 destination check failed'
      );
    }
  }

  if (destinationKind === 'peer' && config.destinationPeer) {
    const peer = config.destinationPeer;
    if (peer.status !== 'active') {
      push(checks, 'dest-peer', 'Bro peer', 'fail', `Peer status is ${peer.status}`);
    } else if (!peer.outboundToken) {
      push(checks, 'dest-peer', 'Bro peer', 'fail', 'Peer has no outbound token; re-pair');
    } else {
      push(
        checks,
        'dest-peer',
        'Bro peer',
        'pass',
        `${peer.name} · quota ${peer.quotaBytes} bytes · used ${peer.usedBytes}`
      );
    }
  }
}

/**
 * Linked copies have no source of their own: validate the parent link and the
 * destination endpoint instead of probing a placeholder source path.
 */
async function validateLinkedCopyConfig(
  config: BackupConfigWithEndpoints,
  deps: ValidateBackupDeps
): Promise<ValidateBackupResult> {
  const checks: ValidateCheck[] = [];
  const destinationKind = config.destinationKind || 'local';

  try {
    const { db } = await import('@/lib/db');
    const { backupConfigs, backupHistory } = await import('@/lib/db/schema');
    const { and, desc, eq, isNotNull } = await import('drizzle-orm');

    const parent = await db.query.backupConfigs.findFirst({
      where: eq(backupConfigs.id, config.copyOfConfigId!),
      with: { destinationServer: { columns: { authType: true } } },
    });
    if (!parent) {
      push(checks, 'copy-parent', 'Parent backup', 'fail', 'Parent backup no longer exists');
    } else if (parent.copyOfConfigId) {
      push(checks, 'copy-parent', 'Parent backup', 'fail', 'Linked copies cannot chain');
    } else if (parent.sourceType === 'lazybackup_instance') {
      push(
        checks,
        'copy-parent',
        'Parent backup',
        'fail',
        'LazyBackup instance backups cannot be linked-copied yet'
      );
    } else if ((parent.destinationKind || 'local') === 'peer') {
      push(
        checks,
        'copy-parent',
        'Parent backup',
        'fail',
        'Cannot copy from a Bro Space destination yet'
      );
    } else if (
      (parent.destinationKind || 'local') === 'server' &&
      parent.destinationServer?.authType === 'password'
    ) {
      push(
        checks,
        'copy-parent',
        'Parent backup',
        'fail',
        'Parent destination server needs SSH key authentication'
      );
    } else {
      const latest = await db.query.backupHistory.findFirst({
        where: and(
          eq(backupHistory.configId, parent.id),
          eq(backupHistory.status, 'success'),
          eq(backupHistory.artifactRemoved, false),
          isNotNull(backupHistory.artifactPath)
        ),
        orderBy: [desc(backupHistory.startTime)],
        columns: { id: true, startTime: true },
      });
      push(
        checks,
        'copy-parent',
        'Parent backup',
        latest ? 'pass' : 'warn',
        latest
          ? `Ready to copy "${parent.name}" (last success ${latest.startTime.toISOString()})`
          : `No successful run of "${parent.name}" yet — run the parent first`
      );
    }
  } catch (error) {
    push(
      checks,
      'copy-parent',
      'Parent backup',
      'fail',
      error instanceof Error ? error.message : 'Could not read the parent backup'
    );
  }

  if (destinationKind === 'server' && !config.destinationServer) {
    push(checks, 'config-dest', 'Destination endpoint', 'fail', 'Destination server is missing');
  } else if (destinationKind === 'server' && config.destinationServer?.authType === 'password') {
    push(
      checks,
      'config-dest',
      'Destination endpoint',
      'fail',
      'Destination server needs SSH key authentication to receive the copy'
    );
  } else if (destinationKind === 's3' && !config.destinationS3Profile) {
    push(
      checks,
      'config-dest',
      'Destination endpoint',
      'fail',
      'Destination S3 profile is missing'
    );
  } else if (destinationKind === 'peer' && !config.destinationPeer) {
    push(checks, 'config-dest', 'Destination endpoint', 'fail', 'Bro peer is missing');
  } else {
    push(
      checks,
      'config-dest',
      'Destination endpoint',
      'pass',
      `Destination kind: ${destinationKind}`
    );
    // Actually probe the destination the same way a normal backup does.
    await validateDestination(config, deps, checks);
  }

  if (config.enableDedup) {
    const dedupPathIssue = dedupDestinationPathIssue(destinationKind, config.destinationPath);
    if (dedupPathIssue) {
      push(checks, 'config-dedup', 'Deduplicated storage', 'fail', dedupPathIssue);
    }
  }

  if (config.enableEncryption || destinationKind === 'peer') {
    const { getEncryptionKeyStatus } = await import('@/lib/crypto/keys');
    const enc = await getEncryptionKeyStatus();
    push(
      checks,
      'config-encryption',
      'Encryption key',
      enc.configured ? 'pass' : 'fail',
      enc.configured
        ? 'age key configured'
        : missingEncryptionKeyMessage({ peerDestination: destinationKind === 'peer' })
    );
  }

  return { ok: checks.every((check) => check.status !== 'fail'), checks };
}

/**
 * Probe a backup config without transferring data or writing history.
 * May create local destination directories (mkdir) so the first real run can succeed.
 */
export async function validateBackupConfig(
  config: BackupConfigWithEndpoints,
  deps: ValidateBackupDeps = defaultValidateDeps
): Promise<ValidateBackupResult> {
  if (config.copyOfConfigId) {
    return validateLinkedCopyConfig(config, deps);
  }

  const checks: ValidateCheck[] = [];
  const sourceKind = config.sourceKind || 'server';
  const destinationKind = config.destinationKind || 'local';
  const sourceType = config.sourceType || 'path';

  // --- Static config ---
  try {
    if (sourceKind === 'server' && !config.server) {
      push(checks, 'config-source', 'Source endpoint', 'fail', 'Source server is missing');
    } else if (sourceKind === 's3' && !config.sourceS3Profile) {
      push(checks, 'config-source', 'Source endpoint', 'fail', 'Source S3 profile is missing');
    } else if (sourceKind === 'git' && !config.sourceGitRepo) {
      push(checks, 'config-source', 'Source endpoint', 'fail', 'Git repository is missing');
    } else {
      push(checks, 'config-source', 'Source endpoint', 'pass', `Source kind: ${sourceKind}`);
    }

    if (destinationKind === 'server' && !config.destinationServer) {
      push(checks, 'config-dest', 'Destination endpoint', 'fail', 'Destination server is missing');
    } else if (destinationKind === 's3' && !config.destinationS3Profile) {
      push(
        checks,
        'config-dest',
        'Destination endpoint',
        'fail',
        'Destination S3 profile is missing'
      );
    } else if (destinationKind === 'peer' && !config.destinationPeer) {
      push(checks, 'config-dest', 'Destination endpoint', 'fail', 'Bro peer is missing');
    } else {
      push(
        checks,
        'config-dest',
        'Destination endpoint',
        'pass',
        `Destination kind: ${destinationKind}`
      );
    }

    if (config.enableDedup && sourceType === 'lazybackup_instance') {
      push(
        checks,
        'config-dedup',
        'Deduplicated storage',
        'fail',
        'Deduplicated storage is not supported for LazyBackup instance backups'
      );
    }
    if (config.enableDedup) {
      const dedupPathIssue = dedupDestinationPathIssue(destinationKind, config.destinationPath);
      if (dedupPathIssue) {
        push(checks, 'config-dedup', 'Deduplicated storage', 'fail', dedupPathIssue);
      }
    }

    // Instance archives are wrapped with their passphrase, never the age vault.
    const usesAgeVault =
      sourceType !== 'lazybackup_instance' &&
      Boolean(config.enableEncryption || destinationKind === 'peer');
    if (usesAgeVault) {
      const { getEncryptionKeyStatus } = await import('@/lib/crypto/keys');
      const enc = await getEncryptionKeyStatus();
      if (!enc.configured) {
        push(
          checks,
          'config-encryption',
          'Encryption key',
          'fail',
          missingEncryptionKeyMessage({ peerDestination: destinationKind === 'peer' })
        );
      } else {
        push(checks, 'config-encryption', 'Encryption key', 'pass', 'age key configured');
      }
    }

    if (sourceType === 'lazybackup_instance') {
      if (sourceKind !== 'local') {
        push(
          checks,
          'config-source-type',
          'Source type',
          'fail',
          'Instance backups require a local source'
        );
      } else if (
        instanceBackupNeedsPassphrase({
          instanceBackupPassphrase: config.instanceBackupPassphrase,
          destinationKind,
          localDestination: config.destinationPath,
        })
      ) {
        push(
          checks,
          'config-source-type',
          'Source type',
          'fail',
          INSTANCE_PASSPHRASE_REQUIRED_MESSAGE
        );
      } else {
        try {
          const { assertInstanceExportReadable } = await import(
            '@/lib/backup/instance-export'
          );
          const { dbPath } = await assertInstanceExportReadable();
          push(
            checks,
            'config-source-type',
            'Source type',
            'pass',
            `Instance export ready (${dbPath})`
          );
        } catch (error) {
          push(
            checks,
            'config-source-type',
            'Source type',
            'fail',
            error instanceof Error ? error.message : 'SQLite database not readable'
          );
        }
      }
    } else if (sourceType === 'docker_volume' && sourceKind !== 'server' && sourceKind !== 'local') {
      push(
        checks,
        'config-source-type',
        'Source type',
        'fail',
        'Docker volume backups require this host or a source server'
      );
    } else if (sourceKind === 's3' && sourceType !== 'path') {
      push(
        checks,
        'config-source-type',
        'Source type',
        'fail',
        'S3 sources only support path (object prefix) backups'
      );
    } else if (sourceKind === 'git' && sourceType !== 'git_repo') {
      push(
        checks,
        'config-source-type',
        'Source type',
        'fail',
        'Git sources only support Git repository (bare mirror) backups'
      );
    } else if (sourceType === 'git_repo' && sourceKind !== 'git') {
      push(
        checks,
        'config-source-type',
        'Source type',
        'fail',
        'Git repository backups require a Git source'
      );
    } else {
      push(checks, 'config-source-type', 'Source type', 'pass', `sourceType=${sourceType}`);
    }
  } catch (error) {
    push(
      checks,
      'config',
      'Configuration',
      'fail',
      error instanceof Error ? error.message : 'Config check failed'
    );
  }

  // --- Schedule ---
  try {
    CronJob.from({ cronTime: config.schedule, onTick: () => {}, start: false });
    push(checks, 'schedule', 'Cron schedule', 'pass', `Valid expression: ${config.schedule}`);
  } catch (error) {
    push(
      checks,
      'schedule',
      'Cron schedule',
      'fail',
      error instanceof Error ? error.message : 'Invalid cron expression'
    );
  }

  // --- Source probes ---
  // Kept open for the server→server reachability check below (one SSH
  // connection instead of two), then disposed.
  let sourceCapabilities: Awaited<ReturnType<typeof testServerBackupCapabilities>> | null = null;
  let sourceSshForS2s: Awaited<ReturnType<typeof connectToServer>> | null = null;
  let sourceIsFile = false;

  if (sourceKind === 'local' && sourceType === 'path') {
    const sourcePath = expandLocalPath(config.sourcePath);
    let sourceReadable = false;
    try {
      await fs.access(sourcePath);
      sourceIsFile = (await fs.stat(sourcePath)).isFile();
      sourceReadable = true;
      push(
        checks,
        'source-path',
        'Source path',
        'pass',
        `Readable${sourceIsFile ? ' (single file)' : ''}: ${sourcePath}`
      );
    } catch {
      const inContainer = await (deps.detectContainer ?? detectRunningInContainer)().catch(
        () => false
      );
      push(
        checks,
        'source-path',
        'Source path',
        'fail',
        localSourceNotAccessibleMessage(sourcePath, inContainer)
      );
    }
    if (sourceReadable) {
      await validateIncludePaths(config, 'local', checks);
    }
  }

  if (sourceKind === 'local' && sourceType === 'docker_volume') {
    let dockerError: string | null = null;
    try {
      await assertLocalDockerAvailable();
    } catch (error) {
      dockerError =
        error instanceof Error ? error.message : 'Docker is not available on this host.';
    }
    if (dockerError) {
      push(checks, 'source-docker', 'Docker on this host', 'fail', dockerError);
    } else {
      push(checks, 'source-docker', 'Docker on this host', 'pass', 'Docker is available');
      try {
        const volumes = await listLocalDockerVolumes();
        if (volumes.includes(config.sourcePath)) {
          push(
            checks,
            'source-volume',
            'Docker volume',
            'pass',
            `Volume exists: ${config.sourcePath}`
          );
          // Hint only: a live DB copied from its volume may not restore.
          try {
            const volumeContainers = await listRunningContainersUsingVolume(
              createLocalDockerRunner(),
              config.sourcePath,
              'this host'
            );
            for (const container of volumeContainers) {
              if (!container.databaseEngine) continue;
              push(
                checks,
                'source-volume-database',
                'Running database on volume',
                'warn',
                databaseVolumeHint(container.name, container.databaseEngine)
              );
            }
          } catch {
            // Docker/volume check above already reported the real problem.
          }
        } else {
          push(
            checks,
            'source-volume',
            'Docker volume',
            'fail',
            `Volume not found: ${config.sourcePath}`
          );
        }
      } catch (error) {
        push(
          checks,
          'source-volume',
          'Docker volume',
          'fail',
          error instanceof Error ? error.message : 'Could not list volumes'
        );
      }
    }
  }

  if (sourceKind === 'server' && config.server) {
    const result = await deps.testServerBackupCapabilities(normalizeServer(config.server));
    sourceCapabilities = result;
    const incrementalEligible = Boolean(config.enableDedup) && sourceType === 'path';
    let sourcePathSsh: Awaited<ReturnType<typeof deps.connectToServer>> | null = null;
    let incrementalProbe: Awaited<ReturnType<typeof probeGnuRemoteTools>> | null = null;
    if (result.success && sourceType === 'path') {
      sourcePathSsh = await deps.connectToServer(normalizeServer(config.server)).catch(() => null);
      if (incrementalEligible && sourcePathSsh) {
        const ssh = sourcePathSsh;
        incrementalProbe = await probeGnuRemoteTools(async (command, probeOptions) => {
          const probe = await ssh.execCommand(command, { signal: probeOptions?.signal });
          return { code: probe.code, stdout: probe.stdout ?? '', stderr: probe.stderr ?? '' };
        }, config.sourcePath);
      }
    }
    if (!result.success) {
      push(
        checks,
        'source-ssh',
        'Source SSH',
        'fail',
        result.message || 'Could not connect to source server'
      );
    } else if (
      !result.rsyncAvailable &&
      !result.scpAvailable &&
      incrementalProbe?.ok !== true
    ) {
      const detail =
        incrementalProbe && !incrementalProbe.ok
          ? `; incremental mode unavailable: ${incrementalProbe.reason}`
          : '';
      push(
        checks,
        'source-ssh',
        'Source SSH',
        'fail',
        (result.message || 'No rsync or scp available for transfers') + detail
      );
    } else {
      push(
        checks,
        'source-ssh',
        'Source SSH',
        result.rsyncAvailable || incrementalProbe?.ok === true ? 'pass' : 'warn',
        result.message || 'Connected'
      );
    }

    if (incrementalEligible && result.success) {
      if (incrementalProbe?.ok) {
        push(
          checks,
          'source-incremental',
          'Incremental source',
          'pass',
          'GNU find and GNU tar available; incremental transfers enabled'
        );
      } else {
        const reason =
          incrementalProbe && !incrementalProbe.ok
            ? incrementalProbe.reason
            : 'could not connect to source';
        push(
          checks,
          'source-incremental',
          'Incremental source',
          'warn',
          `Incremental mode unavailable (${reason}); runs fall back to full transfer`
        );
      }
    }

    if (sourceType === 'docker_volume') {
      if (result.success && result.dockerAvailable) {
        push(checks, 'source-docker', 'Docker on source', 'pass', 'Docker is available');
        const volumeSsh = await deps
          .connectToServer(normalizeServer(config.server))
          .catch(() => null);
        if (volumeSsh) {
          try {
            const volumeContainers = await listRunningContainersUsingVolume(
              createSshDockerRunner(volumeSsh),
              config.sourcePath,
              `server ${config.server.name}`
            );
            for (const container of volumeContainers) {
              if (!container.databaseEngine) continue;
              push(
                checks,
                'source-volume-database',
                'Running database on volume',
                'warn',
                databaseVolumeHint(container.name, container.databaseEngine)
              );
            }
          } catch {
            // Hint only; SSH/Docker checks above already cover failures.
          } finally {
            volumeSsh.dispose();
          }
        }
      } else if (result.success) {
        push(
          checks,
          'source-docker',
          'Docker on source',
          'fail',
          'Docker was not detected on the source server'
        );
      }
    }

    if (sourceType === 'path' && result.success) {
      const ssh = sourcePathSsh;
      if (ssh) {
        try {
          const probe = await ssh.execCommand(
            buildRemoteSourceReadableCommand(config.sourcePath)
          );
          const sshUser = config.server.username;
          if (probe.code === 0) {
            const kind = await ssh.execCommand(buildRemotePathKindCommand(config.sourcePath));
            sourceIsFile = parseRemotePathKind(kind.stdout) === 'file';
            push(
              checks,
              'source-remote-path',
              'Source path on server',
              'pass',
              `Readable by ${sshUser}${sourceIsFile ? ' (single file)' : ''}: ${config.sourcePath}`
            );
            await validateIncludePaths(config, 'server', checks, async (command, stdin) => {
              const result = await ssh.execCommand(command, { stdin });
              return {
                code: result.code,
                stdout: result.stdout ?? '',
                stderr: result.stderr ?? '',
              };
            });
          } else if (probe.code === REMOTE_SOURCE_MISSING_EXIT) {
            push(
              checks,
              'source-remote-path',
              'Source path on server',
              'fail',
              `Not found: ${config.sourcePath}`
            );
          } else {
            const detail = lastRemoteOutputLines(probe.stderr || probe.stdout, 2);
            push(
              checks,
              'source-remote-path',
              'Source path on server',
              'fail',
              `Not readable by SSH user ${sshUser}: ${config.sourcePath}${
                detail ? ` (${detail})` : ''
              }`
            );
          }
        } finally {
          // Reused below for the s2s TCP probe, then disposed.
          sourceSshForS2s = ssh;
        }
      }
    }
  }

  // --- Source and destination on the same machine ---
  if (sourceType === 'path') {
    const ssh = sourceSshForS2s;
    const overlap = await findPathOverlap(config, {
      sourceIsFile,
      deleteExtraneous:
        Boolean(config.deleteExtraneous) && !config.enableDedup && !config.enableEncryption,
      exec: ssh ? (command) => ssh.execCommand(command) : null,
    });
    if (overlap.problem) {
      push(checks, 'path-overlap', 'Source and destination', 'fail', overlap.problem);
    } else if (overlap.exclude) {
      push(
        checks,
        'path-overlap',
        'Source and destination',
        'warn',
        overlapExcludeLog(config.destinationPath, overlap.exclude)
      );
    }
  }

  // --- Server → server transfer mode (no keys are installed here) ---
  if (sourceKind === 'server' && destinationKind === 'server' && config.server && config.destinationServer) {
    const dest = config.destinationServer;
    const hostPort = `${dest.host}:${dest.port}`;
    let reason: string | null = null;

    if (config.enableDedup) {
      reason = 'Deduplicated backups are relayed through this host';
    } else if (config.enableEncryption) {
      reason = 'Encrypted backups are relayed through this host';
    } else if (sourceType === 'docker_volume') {
      reason = 'Docker volume archives are relayed through this host';
    } else if (sourceType === 'database') {
      reason = 'Database dumps are relayed through this host';
    } else if (sourceType !== 'path') {
      reason = `${sourceType} backups are relayed through this host`;
    } else if (!sourceCapabilities?.success) {
      reason = 'Source SSH check failed; every run relays through this host';
    } else if (!sourceCapabilities.rsyncAvailable) {
      reason = 'Source server has no rsync; every run relays through this host';
    } else {
      let probeSsh = sourceSshForS2s;
      let openedForProbe = false;
      if (!probeSsh) {
        probeSsh = await deps.connectToServer(normalizeServer(config.server)).catch(() => null);
        openedForProbe = probeSsh !== null;
      }
      if (!probeSsh) {
        reason = `Could not connect to source to probe ${hostPort}; every run relays through this host`;
      } else {
        try {
          const probe = await deps.probeSourceCanReachDest(probeSsh, dest.host, dest.port);
          if (!probe.ok) {
            reason = `Source cannot reach ${hostPort}; every run relays through this host (2× bandwidth, temp space on this host)`;
          }
        } catch (error) {
          reason = `Source could not probe ${hostPort} (${
            error instanceof Error ? error.message : 'unknown error'
          }); every run relays through this host (2× bandwidth, temp space on this host)`;
        } finally {
          if (openedForProbe) probeSsh.dispose();
        }
      }
    }

    if (reason) {
      push(checks, 's2s-transfer', 'Source → destination', 'warn', reason);
    } else {
      push(
        checks,
        's2s-transfer',
        'Source → destination',
        'pass',
        `Direct transfer possible (${hostPort})`
      );
    }
  }

  // Whatever the destination kind, the source connection kept open above must
  // not leak.
  sourceSshForS2s?.dispose();
  sourceSshForS2s = null;

  if (sourceKind === 's3' && config.sourceS3Profile) {
    try {
      await testS3Connection(toS3ProfileConfig(config.sourceS3Profile));
      const prefix = normalizeS3Prefix(config.sourcePath);
      push(
        checks,
        'source-s3',
        'Source S3',
        'pass',
        `Connection OK (prefix: ${prefix || '(bucket root)'})`
      );
    } catch (error) {
      push(
        checks,
        'source-s3',
        'Source S3',
        'fail',
        error instanceof Error ? error.message : 'S3 source check failed'
      );
    }
  }

  if (sourceKind === 'git' && config.sourceGitRepo) {
    try {
      const { testGitRepo } = await import('@/lib/git/mirror');
      const { resolvePrivateKeyForSshKeyId } = await import('@/lib/ssh');
      const keyContent = config.sourceGitRepo.sshKeyId
        ? await resolvePrivateKeyForSshKeyId(config.sourceGitRepo.sshKeyId)
        : null;
      const result = await testGitRepo({
        url: config.sourceGitRepo.url,
        keyContent,
      });
      push(
        checks,
        'source-git',
        'Git repository',
        'pass',
        result.refCount === 1 ? 'ls-remote OK (1 ref)' : `ls-remote OK (${result.refCount} refs)`
      );
    } catch (error) {
      push(
        checks,
        'source-git',
        'Git repository',
        'fail',
        error instanceof Error ? error.message : 'Git source check failed'
      );
    }
  }

  if (sourceType === 'database') {
    try {
      const conn = connectionFromConfig({
        dbEngine: config.dbEngine,
        dbClient: config.dbClient,
        dbContainer: config.dbContainer,
        dbHost: config.dbHost,
        dbPort: config.dbPort,
        dbUser: config.dbUser,
        dbPassword: config.dbPassword,
        sourcePath: config.sourcePath,
      });
      if (sourceKind === 'local') {
        const result = await testDatabaseConnectionLocal(conn);
        push(
          checks,
          'source-db',
          'Database connection',
          'pass',
          result.stdout?.trim() || 'SELECT 1 OK'
        );
      } else if (config.server) {
        const ssh = await deps.connectToServer(normalizeServer(config.server));
        try {
          const result = await testDatabaseConnectionRemote(ssh, conn);
          push(
            checks,
            'source-db',
            'Database connection',
            'pass',
            result.stdout?.trim() || 'SELECT 1 OK'
          );
        } finally {
          ssh.dispose();
        }
      }
    } catch (error) {
      push(
        checks,
        'source-db',
        'Database connection',
        'fail',
        error instanceof Error ? error.message : 'Database check failed'
      );
    }
  }

  // --- Destination probes ---
  await validateDestination(config, deps, checks);

  // --- Optional metadata preservation (rsync ACLs/xattrs) ---
  if (config.preserveMetadata) {
    const issues: string[] = [];
    const addIssue = (problem: string | null) => {
      if (problem) issues.push(problem);
    };
    addIssue(
      rsyncMetadataCapabilityProblem(
        await probeLocalRsyncCapabilities(),
        'the LazyBackup host'
      )
    );
    const probeServer = async (
      label: string,
      server: NonNullable<BackupConfigWithEndpoints['server']> | null | undefined
    ) => {
      if (!server) return;
      try {
        const ssh = await deps.connectToServer(normalizeServer(server));
        try {
          addIssue(
            rsyncMetadataCapabilityProblem(
              await probeRemoteRsyncCapabilities(ssh),
              `${label} ${server.name?.trim() || server.host}`
            )
          );
        } finally {
          ssh.dispose();
        }
      } catch (error) {
        addIssue(
          `could not probe rsync on ${label} ${server.name?.trim() || server.host}: ${
            error instanceof Error ? error.message : 'connection failed'
          }`
        );
      }
    };
    if (sourceKind === 'server') await probeServer('source server', config.server);
    if (destinationKind === 'server') {
      await probeServer('destination server', config.destinationServer);
    }
    if (issues.length > 0) {
      push(
        checks,
        'preserve-metadata',
        'Metadata preservation',
        'fail',
        `${issues.join('; ')}. Install/upgrade rsync with ACL and xattr support on both ends, or disable preserveMetadata.`
      );
    } else {
      push(
        checks,
        'preserve-metadata',
        'Metadata preservation',
        'pass',
        'rsync supports ACLs and xattrs on all endpoints'
      );
    }
  }

  const ok = checks.every((c) => c.status !== 'fail');
  return { ok, checks };
}
