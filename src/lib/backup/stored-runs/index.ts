import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupConfigs, backupHistory } from '@/lib/db/schema';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { withS3Client, type S3ProfileConfig, type S3SendClient } from '@/lib/s3';
import { normalizeS3ProfileFields } from '@/lib/s3/normalize';
import { connectToServer, type SshSession } from '@/lib/ssh';
import { getAppTimezone } from '@/lib/settings/timezone';
import { sha256File } from '@/lib/peer/digest';
import { assertCanStartBackup, withBackupStartLock } from '../concurrent-run';
import { withEncryptionRecipientsFingerprint } from '../encryption-snapshot';
import { expandLocalPath } from '../local-paths';
import { buildRestoreSnapshot, type RestoreConfigSnapshot } from '../restore-snapshot';
import { buildRemoteSha256Command, parseSha256SumOutput } from '../verify-artifact';
import {
  scanDestinationCandidates,
  type StoredRunArchiveSource,
  type StoredRunCandidate,
  type StoredRunsConfig,
  type StoredRunsScanDeps,
} from './scan';
import {
  StoredRunsRequestError,
  type ImportStoredRunsResult,
  type StoredRunItem,
  type StoredRunsImportInput,
  type StoredRunsScan,
} from './types';

export type StoredRunsOptions = StoredRunsScanDeps & {
  /** Override the app timezone setting (tests). */
  timeZone?: string;
};

async function loadConfig(configId: string): Promise<StoredRunsConfig> {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, configId),
    with: {
      server: true,
      sourceS3Profile: true,
      sourceGitRepo: true,
      destinationServer: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  });
  if (!config) throw new StoredRunsRequestError('Backup configuration not found', 404);
  return config;
}

function assertStoredRunsSupported(config: StoredRunsConfig): void {
  if (config.copyOfConfigId) {
    throw new StoredRunsRequestError(
      'Linked copies do not have their own storage. Find backups on the parent backup instead.'
    );
  }
  const destinationKind = config.destinationKind || 'local';
  if (destinationKind === 'peer') {
    throw new StoredRunsRequestError(
      'Finding backups in storage is not supported for Bro Space destinations.'
    );
  }
  if (destinationKind !== 'local' && destinationKind !== 'server' && destinationKind !== 's3') {
    throw new StoredRunsRequestError(`Unsupported destination kind: ${destinationKind}`);
  }
  if (destinationKind === 'server' && config.destinationServer?.authType !== 'key') {
    throw new StoredRunsRequestError(
      'Finding backups on a server destination needs SSH key login. Switch this server to SSH key first.'
    );
  }
  if (destinationKind === 's3' && !config.destinationS3Profile) {
    throw new StoredRunsRequestError('Destination S3 profile is not configured for this backup.');
  }
}

function publicItem(candidate: StoredRunCandidate): StoredRunItem {
  return {
    id: candidate.id,
    kind: candidate.kind,
    name: candidate.name,
    versionName: candidate.versionName,
    artifactPath: candidate.artifactPath,
    createdAt: candidate.time.toISOString(),
    fromVersionName: candidate.fromVersionName,
    complete: candidate.complete,
    encrypted: candidate.encrypted,
    fileCount: candidate.fileCount,
    totalSize: candidate.totalSize,
  };
}

export async function scanStoredRuns(
  configId: string,
  options: StoredRunsOptions = {}
): Promise<StoredRunsScan> {
  const config = await loadConfig(configId);
  assertStoredRunsSupported(config);
  const timeZone = options.timeZone ?? (await getAppTimezone());
  const result = await scanDestinationCandidates({
    config,
    timeZone,
    deps: options,
  });
  return {
    items: result.candidates.map(publicItem),
    warnings: result.warnings,
  };
}

function s3ProfileConfigFor(config: StoredRunsConfig): S3ProfileConfig | null {
  const profile = config.destinationS3Profile;
  if (!profile) return null;
  return normalizeS3ProfileFields({
    endpoint: profile.endpoint,
    region: profile.region,
    bucket: profile.bucket,
    accessKeyId: profile.accessKeyId,
    secretAccessKey: profile.secretAccessKey,
    forcePathStyle: profile.forcePathStyle ?? true,
  }) as S3ProfileConfig;
}

async function computeArchiveHash(
  source: StoredRunArchiveSource,
  config: StoredRunsConfig,
  deps: StoredRunsOptions,
  sshHolder: { ssh: SshSession | null }
): Promise<string | null> {
  if (source.kind === 'local') {
    return sha256File(source.path, { signal: deps.signal });
  }
  if (source.kind === 'server') {
    if (!sshHolder.ssh) {
      const connect = deps.connectToServer ?? connectToServer;
      if (!config.destinationServer) {
        throw new Error('Destination server is missing from backup configuration');
      }
      sshHolder.ssh = await connect(config.destinationServer);
    }
    const result = await sshHolder.ssh.execCommand(buildRemoteSha256Command(source.path));
    return parseSha256SumOutput(result.stdout || '');
  }
  const profile = s3ProfileConfigFor(config);
  if (!profile) throw new Error('Destination S3 profile is missing from backup configuration');
  const hashFromClient = async (client: S3SendClient) => {
    const response = await client.send(
      new GetObjectCommand({ Bucket: source.bucket, Key: source.key }),
      deps.signal ? { abortSignal: deps.signal } : undefined
    );
    const body = response.Body as AsyncIterable<Uint8Array> | undefined;
    if (!body) throw new Error(`S3 object ${source.key} returned no body`);
    const hash = createHash('sha256');
    for await (const chunk of body) {
      deps.signal?.throwIfAborted();
      hash.update(chunk);
    }
    return hash.digest('hex');
  };
  if (deps.s3Client) return hashFromClient(deps.s3Client);
  return withS3Client(profile, (client) => hashFromClient(client));
}

async function detectLocalSourceIsFile(config: StoredRunsConfig): Promise<boolean> {
  if (
    (config.sourceType || 'path') !== 'path' ||
    (config.sourceKind || 'server') !== 'local'
  ) {
    return false;
  }
  const stat = await fs.stat(expandLocalPath(config.sourcePath)).catch(() => null);
  return stat?.isFile() ?? false;
}

async function buildImportedSnapshot(
  config: StoredRunsConfig,
  candidate: StoredRunCandidate
): Promise<string> {
  const base = buildRestoreSnapshot(config);
  const snapshot: RestoreConfigSnapshot = {
    ...base,
    enableDedup: candidate.dedup,
    enableEncryption:
      (config.sourceType || 'path') === 'lazybackup_instance' ? false : candidate.encrypted,
    enableVersioning: candidate.versionName !== null,
    ...(candidate.kind === 'tree' && (await detectLocalSourceIsFile(config))
      ? { sourceIsFile: true }
      : {}),
  };
  if (snapshot.destinationKind === 's3' && config.destinationS3Profile) {
    snapshot.destinationS3Location = `${config.destinationS3Profile.endpoint}|${config.destinationS3Profile.bucket}`;
  }
  return JSON.stringify(await withEncryptionRecipientsFingerprint(snapshot));
}

export async function importStoredRuns(
  configId: string,
  input: StoredRunsImportInput,
  options: StoredRunsOptions = {}
): Promise<ImportStoredRunsResult> {
  const config = await loadConfig(configId);
  assertStoredRunsSupported(config);
  return withBackupStartLock(configId, async () => {
    try {
      await assertCanStartBackup(configId);
    } catch (error) {
      throw new StoredRunsRequestError(
        error instanceof Error ? error.message : 'A backup, restore or repair is active for this backup',
        409
      );
    }
    const timeZone = options.timeZone ?? (await getAppTimezone());
    const scan = await scanDestinationCandidates({
      config,
      timeZone,
      deps: options,
    });
    const byId = new Map(scan.candidates.map((candidate) => [candidate.id, candidate]));
    const skipped: ImportStoredRunsResult['skipped'] = [];
    const selected: StoredRunCandidate[] = [];
    for (const id of new Set(input.ids)) {
      const candidate = byId.get(id);
      if (!candidate) {
        skipped.push({
          id,
          reason: 'No longer found in storage (or it already has a history row)',
        });
        continue;
      }
      selected.push(candidate);
    }
    if (selected.length === 0) return { imported: [], skipped };

    const sshHolder: { ssh: SshSession | null } = { ssh: null };
    const rows: Array<typeof backupHistory.$inferInsert> = [];
    const imported: ImportStoredRunsResult['imported'] = [];
    const importedAt = new Date().toISOString();
    try {
      for (const candidate of selected) {
        let artifactSha256 = candidate.artifactSha256;
        if (
          artifactSha256 === null &&
          candidate.archiveSource &&
          candidate.kind === 'archive'
        ) {
          try {
            artifactSha256 = await computeArchiveHash(
              candidate.archiveSource,
              config,
              options,
              sshHolder
            );
          } catch (error) {
            skipped.push({
              id: candidate.id,
              reason: `Could not read the archive: ${error instanceof Error ? error.message : String(error)}`,
            });
            continue;
          }
        }
        const historyId = crypto.randomUUID();
        const snapshot = await buildImportedSnapshot(config, candidate);
        const logOutput = `Imported from storage on ${importedAt}`;
        rows.push({
          id: historyId,
          configId: config.id,
          startTime: candidate.time,
          endTime: candidate.time,
          status: 'success',
          fileCount: candidate.fileCount,
          totalSize: candidate.totalSize,
          transferredSize: candidate.totalSize,
          artifactSize: candidate.artifactSize,
          logOutput,
          artifactPath: candidate.artifactPath,
          versionPath: candidate.versionPath,
          artifactSha256,
          configSnapshot: snapshot,
          sourceHasFiles: candidate.sourceHasFiles,
          hasWarnings: false,
        });
        imported.push({
          id: candidate.id,
          historyId,
          artifactPath: candidate.artifactPath,
          createdAt: candidate.time.toISOString(),
        });
      }
      if (rows.length > 0) {
        await db.transaction(async (tx) => {
          for (const row of rows) {
            await tx.insert(backupHistory).values(row);
          }
        });
      }
      return { imported, skipped };
    } finally {
      sshHolder.ssh?.dispose();
    }
  });
}
