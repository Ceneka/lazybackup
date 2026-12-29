/**
 * Land a packed `.gz` artifact into a destination's content-defined chunk
 * store and write its manifest. Shared by normal runs and linked copies.
 *
 * The store always lives at the destination *base* (`<base>/.lazybackup-chunks`)
 * while the manifest goes next to where the archive would have landed
 * (including the version folder when versioning is enabled).
 */
import type { peers, servers } from '@/lib/db/schema';
import type { S3ProfileConfig } from '@/lib/s3';
import { formatS3ArtifactPath, joinS3Key } from '@/lib/s3';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
  type Server,
} from '@/lib/ssh';
import type { SshSession } from '@/lib/ssh/session';
import {
  getActiveAgeKey,
  requireDecryptIdentities,
} from '@/lib/crypto/keys';
import { resolveEncryptRecipientsForHistory } from '@/lib/backup/encryption-snapshot';
import {
  chunkManifestName,
  createIndexCachedChunkStore,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  dedupDestinationPathIssue,
  deriveChunkKey,
  indexCacheLogLine,
  landChunkedArtifact,
  type ChunkStore,
  type LandChunkedArtifactStats,
  type MemberItem,
  type MemberProducerContext,
} from '@/lib/dedup';
import { keyFingerprintForChunkKey } from '@/lib/dedup/catalog';
import * as fs from 'fs/promises';
import * as path from 'path';
import { normalizeS3Prefix } from './destination';
import { assertLocalDestinationPath } from './local-paths';
import type { LandLocalFileArtifactResult } from './land-file';
import { createPeerChunkStore } from './dedup-peer-store';
import { countUnackedPeerRunObjects } from '@/lib/peer/run-objects';
import type { DedupArchiveStreamInput } from './dedup-archive-stream';

type ServerRow = typeof servers.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

export type LandDedupArtifactResult = LandLocalFileArtifactResult & {
  stats: LandChunkedArtifactStats;
  /** Logical backup size before chunking (`.gz` file/stream bytes or raw tar stream bytes). */
  packedSize: number;
  manifestRelPath: string;
};

/**
 * Factory for the member-stream input (incremental path backups). It receives
 * the chunk-key fingerprint so the local catalog can reset when it changes.
 */
export type DedupLandingMembersFactory = (info: {
  keyFingerprint: string;
  encrypted: boolean;
}) => {
  produce: (
    ctx: MemberProducerContext
  ) => AsyncIterable<MemberItem> | Promise<AsyncIterable<MemberItem>>;
  extraLog?: () => string | string[] | null | undefined;
};

function normalizeServer(server: ServerRow): Server {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

function assertRelDir(relDir: string): string {
  if (!relDir) return '';
  const segments = relDir.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\')) {
      throw new Error(`Invalid version folder for chunk manifest: ${relDir}`);
    }
  }
  return relDir;
}

function localVersionRelDir(baseDir: string, localDestination: string): string {
  const rel = path.relative(baseDir, path.resolve(localDestination));
  if (!rel) return '';
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Local destination ${localDestination} is outside its base directory ${baseDir}`
    );
  }
  return assertRelDir(rel.split(path.sep).join('/'));
}

function remoteVersionRelDir(basePath: string, remoteDestination: string): string {
  const base = basePath.replace(/\/+$/, '') || '/';
  const dest = remoteDestination.replace(/\/+$/, '') || '/';
  if (dest === base) return '';
  if (base === '/') return assertRelDir(dest.replace(/^\/+/, ''));
  if (!dest.startsWith(`${base}/`)) {
    throw new Error(
      `Remote destination ${remoteDestination} is outside its base directory ${basePath}`
    );
  }
  return assertRelDir(dest.slice(base.length + 1));
}

function s3VersionRelDir(basePrefix: string, versionPrefix: string): string {
  const base = normalizeS3Prefix(basePrefix);
  const dest = normalizeS3Prefix(versionPrefix);
  if (dest === base) return '';
  if (!base) return assertRelDir(dest);
  if (!dest.startsWith(`${base}/`)) {
    throw new Error(
      `S3 destination prefix ${versionPrefix} is outside its base prefix ${basePrefix}`
    );
  }
  return assertRelDir(dest.slice(base.length + 1));
}

/**
 * Chunk-land a local `.gz` file to local / server / S3 and return a
 * `landLocalFileArtifact`-shaped result whose artifact path is the manifest.
 */
export async function landDedupArtifact(options: {
  localFilePath?: string;
  /** Alternative to localFilePath: produce tar members directly (incremental path). */
  members?: DedupLandingMembersFactory;
  /** Alternative to localFilePath: a live gzip stream (no staged archive). */
  stream?: DedupArchiveStreamInput;
  archiveName: string;
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  localDestination?: string | null;
  remoteDestination?: string | null;
  destinationServer?: ServerRow | null;
  destinationPeer?: PeerRow | null;
  /** Peer version prefix (base + version folder when versioning is on). */
  peerPrefix?: string | null;
  destSsh?: SshSession | null;
  s3DestProfile?: S3ProfileConfig | null;
  s3DestinationPrefix?: string | null;
  /** Backup config id (chunk id HMAC scope when encrypting). */
  configId: string;
  /** Run history id; required for Bro Space destinations (delivery tracking). */
  historyId?: string;
  /** Destination base path/prefix from the config (without version folder). */
  destinationPath: string;
  encrypt: boolean;
  bandwidthLimitKbps?: number | null;
  signal?: AbortSignal;
}): Promise<LandDedupArtifactResult> {
  const { destinationKind, archiveName } = options;
  const inputCount =
    Number(Boolean(options.localFilePath)) +
    Number(Boolean(options.members)) +
    Number(Boolean(options.stream));
  if (inputCount !== 1) {
    throw new Error('landDedupArtifact requires exactly one of localFilePath, members or stream');
  }
  options.signal?.throwIfAborted();
  const pathIssue = dedupDestinationPathIssue(destinationKind, options.destinationPath);
  if (pathIssue) {
    throw new Error(pathIssue);
  }
  // Bro Space destinations are always age-encrypted (chunks/indexes too).
  const effectiveEncrypt = destinationKind === 'peer' ? true : options.encrypt;

  const manifestName = chunkManifestName(archiveName);
  let manifestRelPath = '';
  let peerManifestKey = '';
  let store: ChunkStore | null = null;
  let artifactPath = '';
  let usedMethod = '';
  let destSsh = options.destSsh ?? null;
  let cleanupDestIdentity: (() => Promise<void>) | undefined;
  let openedSession: SshSession | null = null;

  try {
    let encryption: { recipients: string[]; chunkKey: Buffer } | null = null;
    let decryptIdentities: string[] | undefined;
    if (effectiveEncrypt) {
      const recipients = await resolveEncryptRecipientsForHistory(options.historyId);
      const active = await getActiveAgeKey();
      if (!active || !active.identity?.trim()) {
        throw new Error(
          'Encryption is enabled but no age key is configured. Generate a key in Settings → Encryption.'
        );
      }
      encryption = {
        recipients,
        chunkKey: deriveChunkKey(active.identity, options.configId, recipients),
      };
      decryptIdentities = await requireDecryptIdentities();
    }

    if (destinationKind === 'local') {
      const baseDir = assertLocalDestinationPath(options.destinationPath);
      if (!options.localDestination) {
        throw new Error('Local destination path is required');
      }
      const relDir = localVersionRelDir(baseDir, options.localDestination);
      manifestRelPath = relDir ? `${relDir}/${manifestName}` : manifestName;
      store = createLocalChunkStore({ baseDir });
      artifactPath = path.join(path.resolve(options.localDestination), manifestName);
      usedMethod = 'dedup-local';
    } else if (destinationKind === 'server') {
      if (!options.destinationServer || !options.remoteDestination) {
        throw new Error('Destination server is required');
      }
      const basePath = options.destinationPath.replace(/\/+$/, '') || '/';
      const relDir = remoteVersionRelDir(basePath, options.remoteDestination);
      manifestRelPath = relDir ? `${relDir}/${manifestName}` : manifestName;
      const server = normalizeServer(options.destinationServer);
      if (!destSsh) {
        destSsh = await connectToServer(server);
        openedSession = destSsh;
      }
      const destKey = await resolvePrivateKeyForServer(server);
      const identity = await writeTemporarySshIdentityFile(destKey);
      cleanupDestIdentity = identity.cleanup;
      store = createIndexCachedChunkStore(
        createSshChunkStore({
          session: destSsh,
          basePath,
          commandTarget: {
            username: server.username,
            host: server.host,
            port: server.port,
            identityKeyPath: identity.path,
          },
        }),
        {
          configId: options.configId,
          identity: {
            kind: 'ssh',
            serverId: server.id,
            host: server.host,
            port: server.port,
            basePath,
          },
        }
      );
      const dest = options.remoteDestination.replace(/\/+$/, '') || '/';
      artifactPath = dest === '/' ? `/${manifestName}` : `${dest}/${manifestName}`;
      usedMethod = 'dedup-push';
    } else if (destinationKind === 's3') {
      if (!options.s3DestProfile || options.s3DestinationPrefix == null) {
        throw new Error('S3 destination is required');
      }
      const basePrefix = normalizeS3Prefix(options.destinationPath);
      const relDir = s3VersionRelDir(basePrefix, options.s3DestinationPrefix);
      manifestRelPath = relDir ? `${relDir}/${manifestName}` : manifestName;
      store = createIndexCachedChunkStore(
        createS3ChunkStore({ profile: options.s3DestProfile, prefix: basePrefix }),
        {
          configId: options.configId,
          identity: {
            kind: 's3',
            endpoint: options.s3DestProfile.endpoint,
            region: options.s3DestProfile.region,
            bucket: options.s3DestProfile.bucket,
            prefix: basePrefix,
          },
        }
      );
      const key = joinS3Key(options.s3DestinationPrefix, manifestName);
      artifactPath = formatS3ArtifactPath(options.s3DestProfile.bucket, key);
      usedMethod = 'dedup-s3';
    } else if (destinationKind === 'peer') {
      if (!options.destinationPeer) {
        throw new Error('Destination peer is required');
      }
      const peer = options.destinationPeer;
      if (peer.status !== 'active') {
        throw new Error(
          `Peer "${peer.name}" is ${peer.status}; re-pair before backing up to it`
        );
      }
      if (!options.historyId) {
        throw new Error('historyId is required for deduplicated Bro Space destinations');
      }
      const base = normalizeS3Prefix(options.destinationPath);
      const versionPrefix = normalizeS3Prefix(options.peerPrefix ?? base);
      const relDir = s3VersionRelDir(base, versionPrefix);
      manifestRelPath = relDir ? `${relDir}/${manifestName}` : manifestName;
      peerManifestKey = joinS3Key(versionPrefix, manifestName);
      store = createPeerChunkStore({
        peer,
        base,
        historyId: options.historyId,
        configId: options.configId,
        identities: decryptIdentities,
        bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
      });
      artifactPath = `peer://${peer.id}/${peerManifestKey}`;
      usedMethod = 'dedup-peer';
    } else {
      throw new Error(`Unsupported destination kind: ${destinationKind}`);
    }

    const memberInput = options.members?.({
      keyFingerprint: keyFingerprintForChunkKey(encryption?.chunkKey ?? null),
      encrypted: encryption !== null,
    });
    const streamInput = options.stream ?? null;
    const landed = streamInput
      ? await landChunkedArtifact({
          archiveName,
          store: store!,
          manifestRelPath,
          encryption,
          identities: decryptIdentities,
          bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
          signal: options.signal,
          input: { kind: 'stream', open: streamInput.open },
        })
      : memberInput
      ? await landChunkedArtifact({
          archiveName,
          store: store!,
          manifestRelPath,
          encryption,
          identities: decryptIdentities,
          bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
          signal: options.signal,
          input: {
            kind: 'members',
            produce: memberInput.produce,
            extraLog: memberInput.extraLog,
          },
        })
      : await landChunkedArtifact({
          localFilePath: options.localFilePath!,
          archiveName,
          store: store!,
          manifestRelPath,
          encryption,
          identities: decryptIdentities,
          bandwidthLimitKbps: options.bandwidthLimitKbps ?? null,
          signal: options.signal,
        });
    const packedSize = streamInput
      ? streamInput.bytes()
      : memberInput
        ? landed.stats.rawBytes
        : (await fs.stat(options.localFilePath!)).size;
    const mailboxPending =
      destinationKind === 'peer' && options.historyId
        ? (await countUnackedPeerRunObjects(options.historyId)) > 0
        : undefined;
    const cacheLine = indexCacheLogLine(store);
    const stdout = [
      landed.log,
      ...(cacheLine ? [cacheLine] : []),
      `Archive: ${archiveName}`,
      `Size: ${packedSize} bytes`,
      ...(destinationKind === 'peer' && options.destinationPeer
        ? [
            `Peer: ${options.destinationPeer.name}`,
            `Object: ${peerManifestKey}`,
            ...(mailboxPending
              ? [
                  'Mailbox: packs, indexes and manifest staged locally — waiting for bro to pull and ACK (not yet stored on peer)',
                ]
              : []),
          ]
        : []),
    ].join('\n');

    return {
      artifactPath,
      usedMethod,
      stdout,
      destSsh,
      cleanupDestIdentity,
      artifactSha256: landed.manifestSha256,
      size: landed.manifestBytes.byteLength + landed.stats.newStoredBytes,
      stats: landed.stats,
      packedSize,
      manifestRelPath: landed.manifestRelPath,
      ...(destinationKind === 'peer' ? { mailboxPending } : {}),
    };
  } catch (error) {
    await cleanupDestIdentity?.().catch(() => {});
    cleanupDestIdentity = undefined;
    if (openedSession) {
      openedSession.dispose();
      destSsh = options.destSsh ?? null;
      openedSession = null;
    }
    throw error;
  } finally {
    await store?.dispose?.().catch(() => {});
  }
}
