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
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  CHUNK_STORE_DIR,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  isChunkManifestName,
  isChunkMissingError,
  manifestStoreResolvesToStore,
  materializeChunkedArtifact,
  parseChunkManifest,
  type ChunkManifest,
  type ChunkStore,
} from '@/lib/dedup';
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

/** True when the basename of an artifact path/URL is a chunk manifest. */
export function isChunkManifestArtifactPath(artifactPath: string): boolean {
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

function deriveLocalLocation(
  manifestPath: string,
  manifest: ChunkManifest
): { baseDir: string; manifestRelPath: string } {
  const abs = path.resolve(manifestPath);
  const manifestDir = path.dirname(abs);
  const storeDir = path.resolve(manifestDir, manifest.store);
  if (path.basename(storeDir) !== CHUNK_STORE_DIR) {
    throw invalidStoreLocation(manifestPath, manifest.store);
  }
  const baseDir = path.dirname(storeDir);
  const manifestRelPath = path.relative(baseDir, abs).split(path.sep).join('/');
  if (!manifestStoreResolvesToStore(manifestRelPath, manifest.store)) {
    throw invalidStoreLocation(manifestPath, manifest.store);
  }
  return { baseDir, manifestRelPath };
}

function deriveS3Location(
  manifestKey: string,
  manifest: ChunkManifest,
  artifactPath: string
): { basePrefix: string; manifestRelPath: string } {
  const manifestDir = path.posix.dirname(manifestKey);
  const storeKey = path.posix.normalize(path.posix.join(manifestDir, manifest.store));
  const suffix = `/${CHUNK_STORE_DIR}`;
  let basePrefix: string;
  if (storeKey === CHUNK_STORE_DIR) {
    basePrefix = '';
  } else if (storeKey.endsWith(suffix)) {
    basePrefix = storeKey.slice(0, -suffix.length);
  } else {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  if (
    basePrefix === '..' ||
    basePrefix.startsWith('../') ||
    basePrefix.split('/').some((segment) => segment === '..')
  ) {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  const manifestRelPath = basePrefix
    ? manifestKey.startsWith(`${basePrefix}/`)
      ? manifestKey.slice(basePrefix.length + 1)
      : ''
    : manifestKey;
  if (!manifestRelPath || !manifestStoreResolvesToStore(manifestRelPath, manifest.store)) {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  return { basePrefix, manifestRelPath };
}

function deriveRemoteLocation(
  manifestRemote: string,
  manifest: ChunkManifest,
  artifactPath: string
): { basePath: string; manifestRelPath: string } {
  const manifestDir = path.posix.dirname(manifestRemote);
  const storeDir = path.posix.normalize(path.posix.join(manifestDir, manifest.store));
  let basePath: string;
  if (storeDir === CHUNK_STORE_DIR) {
    basePath = '.';
  } else if (storeDir === `/${CHUNK_STORE_DIR}`) {
    basePath = '/';
  } else if (storeDir.endsWith(`/${CHUNK_STORE_DIR}`)) {
    basePath = storeDir.slice(0, -(CHUNK_STORE_DIR.length + 1));
  } else {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  if (
    basePath === '..' ||
    basePath.startsWith('../') ||
    basePath.split('/').some((segment) => segment === '..')
  ) {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  let manifestRelPath: string;
  if (basePath === '/') {
    manifestRelPath = manifestRemote.replace(/^\/+/, '');
  } else if (basePath === '.') {
    manifestRelPath = manifestRemote.startsWith('/')
      ? ''
      : manifestRemote.replace(/^\.\//, '');
  } else if (manifestRemote.startsWith(`${basePath}/`)) {
    manifestRelPath = manifestRemote.slice(basePath.length + 1);
  } else {
    manifestRelPath = '';
  }
  if (!manifestRelPath || !manifestStoreResolvesToStore(manifestRelPath, manifest.store)) {
    throw invalidStoreLocation(artifactPath, manifest.store);
  }
  return { basePath, manifestRelPath };
}

async function readS3ManifestBytes(
  profile: S3ProfileConfig,
  key: string,
  artifactPath: string
): Promise<Uint8Array> {
  const client = await createS3Client(profile);
  try {
    const result = await client.send(
      new GetObjectCommand({ Bucket: profile.bucket, Key: key })
    );
    if (!result.Body) {
      throw new Error(`Empty body for s3://${profile.bucket}/${key}`);
    }
    return await result.Body.transformToByteArray();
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
  if (/Invalid chunk manifest|integrity check failed/i.test(message)) {
    return restoreRequestError(message, 'not-restorable');
  }
  return error instanceof Error ? error : new Error(message);
}

export async function materializeDedupArtifact(
  options: MaterializeDedupArtifactOptions
): Promise<{ localPath: string; tempDir: string }> {
  const artifactPath = options.artifactPath;
  const kind = options.destinationKind || 'local';
  if (!isChunkManifestArtifactPath(artifactPath)) {
    throw restoreRequestError(
      `Not a deduplicated backup manifest: ${artifactPath}`,
      'invalid-request'
    );
  }
  if (kind === 'peer') {
    throw restoreRequestError(
      'Deduplicated backups on Bro Space destinations are not supported',
      'not-restorable'
    );
  }

  let tempDir: string | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let ssh: SshSession | null = null;

  try {
    let manifestBytes: Uint8Array;
    let manifest: ChunkManifest;
    let store: ChunkStore;
    let manifestRelPath: string;

    if (kind === 'local') {
      const manifestPath = path.resolve(artifactPath);
      try {
        manifestBytes = await fs.readFile(manifestPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          throw restoreRequestError(
            `Backup artifact not found on disk: ${artifactPath}`,
            'artifact-missing'
          );
        }
        throw error;
      }
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveLocalLocation(manifestPath, manifest);
      store = createLocalChunkStore({ baseDir: location.baseDir });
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
      manifestBytes = await readS3ManifestBytes(profile, parsed.key, artifactPath);
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveS3Location(parsed.key, manifest, artifactPath);
      store = createS3ChunkStore({ profile, prefix: location.basePrefix });
      manifestRelPath = location.manifestRelPath;
    } else if (kind === 'server') {
      const server = assertServerDestPullable(options.destinationServer);
      const serverConfig = normalizeServer(server);
      ssh = await connectToServer(serverConfig);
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
      manifestBytes = await fs.readFile(probePath);
      await fs.rm(probePath, { force: true });
      manifest = parseManifestOrThrow(manifestBytes, artifactPath);
      const location = deriveRemoteLocation(artifactPath, manifest, artifactPath);
      store = createSshChunkStore({
        session: ssh,
        basePath: location.basePath,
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

    // materializeChunkedArtifact re-reads the manifest through the store and
    // performs the authoritative SHA/format/integrity validation.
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
    await cleanupIdentity?.().catch(() => {});
    ssh?.dispose();
  }
}
