/**
 * Materialize a deduplicated artifact (chunk manifest) back into a plain `.gz`
 * file for restore, or an `.age` wrapper for download of encrypted backups.
 *
 * The chunk store base is deduced from the manifest itself (`manifest.store`
 * relative to the manifest folder) so callers only need the artifact path /
 * endpoint they already have from the history row.
 */
import { GetObjectCommand } from '@aws-sdk/client-s3';
import type { peers, servers, s3Profiles } from '@/lib/db/schema';
import { createHash } from 'crypto';
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  MAX_MANIFEST_BYTES,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  deriveLocalManifestLocation,
  deriveRemoteManifestLocation,
  deriveS3ManifestLocation,
  isChunkManifestName,
  isChunkMissingError,
  materializeChunkedArtifact,
  parseChunkManifest,
  readBoundedS3Body,
  type ChunkManifest,
  type ChunkStore,
} from '@/lib/dedup';
import { readFileBounded } from '@/lib/dedup/store';
import {
  createS3Client,
  parseS3ArtifactPath,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
  type Server,
} from '@/lib/ssh';
import { remotePathShellWord } from '@/lib/ssh/rsync';
import type { SshSession } from '@/lib/ssh/session';
import { streamRemoteCommandToFile } from '@/lib/ssh/stream-command';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  isRestoreError,
  mapS3DownloadError,
  restoreRequestError,
} from './restore-errors';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

export type MaterializeDedupArtifactOptions = {
  artifactPath: string;
  destinationKind?: string | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
  destinationServer?: ServerRow | null;
  /** Expected SHA-256 of the manifest bytes (history artifactSha256). */
  expectedSha256?: string | null;
  /**
   * True/default: return the plain `.gz` (decrypting encrypted manifests).
   * False (download): an encrypted manifest is re-wrapped as `<archive>.age`.
   */
  decrypt?: boolean;
  /** The run's snapshot enableDedup flag; required to treat a path as manifest. */
  enableDedup?: boolean | null;
  signal?: AbortSignal;
};

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeServer(server: ServerRow): Server {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

function s3ProfileFromRow(row: S3ProfileRow): S3ProfileConfig {
  return {
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    accessKeyId: row.accessKeyId,
    secretAccessKey: row.secretAccessKey,
    forcePathStyle: row.forcePathStyle ?? true,
  };
}

/**
 * True when an artifact is a deduplicated chunk manifest: the run's snapshot
 * says dedup was enabled AND the basename has the manifest suffix. A plain
 * backup whose path merely ends in `.chunks.json` must stay a normal artifact.
 */
export function isChunkManifestArtifactPath(
  artifactPath: string,
  enableDedup?: boolean | null
): boolean {
  if (enableDedup !== true) return false;
  const base = artifactPath.split(/[\\/]/).filter(Boolean).pop() || '';
  return isChunkManifestName(base);
}

function parseManifestOrThrow(bytes: Uint8Array, artifactPath: string): ChunkManifest {
  try {
    return parseChunkManifest(bytes);
  } catch (error) {
    throw restoreRequestError(
      `Cannot restore deduplicated backup ${artifactPath}: ${describeError(error)}`,
      'not-restorable'
    );
  }
}

function invalidStoreLocation(artifactPath: string, detail?: string): Error {
  return restoreRequestError(
    `Invalid chunk manifest store location for ${artifactPath}${detail ? `: ${detail}` : ''}`,
    'not-restorable'
  );
}

function verifyManifestBytes(
  manifestBytes: Uint8Array,
  artifactPath: string,
  expectedSha256?: string | null
): void {
  if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
    throw restoreRequestError(
      `Chunk manifest ${artifactPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes`,
      'not-restorable'
    );
  }
  if (expectedSha256 != null) {
    const expected = expectedSha256.trim().toLowerCase();
    const actual = createHash('sha256').update(manifestBytes).digest('hex');
    if (expected !== actual) {
      throw restoreRequestError(
        `Chunk manifest integrity check failed for ${artifactPath}: expected sha256 ${expected}, got ${actual}`,
        'not-restorable'
      );
    }
  }
}

async function readS3ManifestBytes(
  profile: S3ProfileConfig,
  key: string,
  artifactPath: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const client = await createS3Client(profile);
  try {
    const result = await client.send(
      new GetObjectCommand({ Bucket: profile.bucket, Key: key }),
      { abortSignal: signal }
    );
    if (!result.Body) {
      throw new Error(`Empty body for s3://${profile.bucket}/${key}`);
    }
    if (
      typeof result.ContentLength === 'number' &&
      result.ContentLength > MAX_MANIFEST_BYTES
    ) {
      throw new Error(
        `Chunk manifest ${artifactPath} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes (${result.ContentLength} bytes)`
      );
    }
    return await readBoundedS3Body(
      result.Body,
      MAX_MANIFEST_BYTES,
      `Chunk manifest ${artifactPath}`
    );
  } catch (error) {
    throw mapS3DownloadError(error, artifactPath);
  } finally {
    client.destroy();
  }
}

function assertServerDestPullable(server: ServerRow | null | undefined): ServerRow {
  if (!server) {
    throw restoreRequestError(
      'Destination server is missing; cannot pull the restore artifact',
      'destination-missing'
    );
  }
  if (server.authType !== 'key') {
    throw restoreRequestError(
      `Restore from this SSH destination needs an SSH key on ${server.name?.trim() || 'the dest server'} (password-only cannot pull the artifact).`,
      'not-restorable'
    );
  }
  return server;
}

function mapMaterializeError(error: unknown, artifactPath: string): Error {
  if (isRestoreError(error)) return error;
  const message = describeError(error);
  if (isChunkMissingError(error) || /is missing from/i.test(message)) {
    return restoreRequestError(message, 'artifact-missing');
  }
  if (/Failed to decrypt|identities are required|could not be decrypted|sealed chunk metadata/i.test(message)) {
    return restoreRequestError(message, 'decrypt-failed');
  }
  if (
    /Invalid chunk manifest|integrity check failed|exceeds maximum size|exceeded maximum|too large/i.test(
      message
    )
  ) {
    return restoreRequestError(message, 'not-restorable');
  }
  return error instanceof Error ? error : new Error(message);
}

export async function materializeDedupArtifact(
  options: MaterializeDedupArtifactOptions
): Promise<{ localPath: string; tempDir: string }> {
  const artifactPath = options.artifactPath;
  const kind = options.destinationKind || 'local';
  if (!isChunkManifestArtifactPath(artifactPath, options.enableDedup)) {
    throw restoreRequestError(
      `Not a deduplicated backup manifest: ${artifactPath}`,
      'invalid-request'
    );
  }
  if (kind === 'peer') {
    throw restoreRequestError(
      'Restore from Bro Space for deduplicated runs is not implemented yet',
      'not-restorable'
    );
  }
  options.signal?.throwIfAborted();

  let tempDir: string | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let ssh: SshSession | null = null;
  let store: ChunkStore | null = null;

  try {
    let manifestBytes: Uint8Array;
    let manifest: ChunkManifest;
    let manifestRelPath: string;

    if (kind === 'local') {
      const manifestPath = path.resolve(artifactPath);
      try {
        manifestBytes = await readFileBounded(
          manifestPath,
          MAX_MANIFEST_BYTES,
          `Chunk manifest ${artifactPath}`
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw restoreRequestError(
            `Backup artifact not found on disk: ${artifactPath}`,
            'artifact-missing'
          );
        }
        throw error;
      }
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveLocalManifestLocation(manifestPath, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createLocalChunkStore({ baseDir: location.base });
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 's3') {
      if (!options.destinationS3Profile) {
        throw restoreRequestError(
          'Destination S3 profile is missing; cannot download artifact',
          'destination-missing'
        );
      }
      const parsed = parseS3ArtifactPath(artifactPath);
      if (!parsed) {
        throw restoreRequestError(
          `Invalid S3 artifact path: ${artifactPath}`,
          'artifact-missing'
        );
      }
      const profile = s3ProfileFromRow(options.destinationS3Profile);
      if (parsed.bucket !== profile.bucket) {
        throw restoreRequestError(
          `Artifact bucket ${parsed.bucket} does not match profile bucket ${profile.bucket}`,
          'artifact-missing'
        );
      }
      manifestBytes = await readS3ManifestBytes(
        profile,
        parsed.key,
        artifactPath,
        options.signal
      );
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveS3ManifestLocation(parsed.key, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createS3ChunkStore({ profile, prefix: location.base });
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 'server') {
      const server = assertServerDestPullable(options.destinationServer);
      const serverConfig = normalizeServer(server);
      ssh = await connectToServer(serverConfig, { signal: options.signal });
      const privateKey = await resolvePrivateKeyForServer(serverConfig);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-'));
      const probePath = path.join(tempDir, '.manifest.read');
      try {
        await streamRemoteCommandToFile({
          username: server.username,
          host: server.host,
          port: server.port,
          identityKeyPath: identity.path,
          remoteCommand: `cat ${remotePathShellWord(artifactPath)}`,
          outputPath: probePath,
          signal: options.signal,
          maxBytes: MAX_MANIFEST_BYTES,
        });
      } catch (error) {
        const message = describeError(error);
        if (/No such file|does not exist|not found|Cannot open|cat:/i.test(message)) {
          throw restoreRequestError(
            `Backup artifact not found on dest server: ${artifactPath}`,
            'artifact-missing'
          );
        }
        throw error;
      }
      manifestBytes = await readFileBounded(
        probePath,
        MAX_MANIFEST_BYTES,
        `Chunk manifest ${artifactPath}`
      );
      await fs.rm(probePath, { force: true });
      verifyManifestBytes(manifestBytes, artifactPath, options.expectedSha256);
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveRemoteManifestLocation(artifactPath, manifest.store);
      if (!location) throw invalidStoreLocation(artifactPath, manifest.store);
      store = createSshChunkStore({
        session: ssh,
        basePath: location.base,
        commandTarget: {
          username: server.username,
          host: server.host,
          port: server.port,
          identityKeyPath: identity.path,
        },
      });
      manifestRelPath = location.manifestRelPath;
    } else {
      throw restoreRequestError(
        'Restore is only supported when the backup destination is on the LazyBackup host, S3, a bro peer, or an SSH server with key auth',
        'not-restorable'
      );
    }

    // The manifest was read, hash-checked and parsed once above; pass the
    // verified bytes into materialization so it never re-reads from storage.
    const encrypted = manifest.encryption === 'age';
    let identities: string[] | undefined;
    let reencryptRecipients: string[] | undefined;
    if (encrypted) {
      // Encrypted manifests always need identities to verify sealed metadata
      // and chunks; a download (decrypt=false) re-wraps the result as .age.
      identities = await requireDecryptIdentities();
      if (options.decrypt === false) {
        reencryptRecipients = await requireEncryptRecipients();
      }
    }

    if (!tempDir) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-dedup-'));
    }
    const outputDir = tempDir;
    const materialized = await materializeChunkedArtifact({
      store,
      manifestRelPath,
      expectedManifestSha256: options.expectedSha256 ?? null,
      manifestBytes,
      outputDir,
      identities,
      reencryptRecipients,
      signal: options.signal,
    });
    if (reencryptRecipients) {
      // Do not leave the plaintext archive beside the .age copy in temp.
      const plainPath = path.join(outputDir, manifest.archive);
      if (materialized.localPath !== plainPath) {
        await fs.rm(plainPath, { force: true }).catch(() => {});
      }
    }
    const finalTempDir = outputDir;
    tempDir = null;
    return { localPath: materialized.localPath, tempDir: finalTempDir };
  } catch (error) {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
    throw mapMaterializeError(error, artifactPath);
  } finally {
    await store?.dispose?.().catch(() => {});
    await cleanupIdentity?.().catch(() => {});
    ssh?.dispose();
  }
}
