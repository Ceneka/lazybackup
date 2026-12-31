import type { peers, servers } from '@/lib/db/schema';
import { sha256File } from '@/lib/peer/digest';
import { uploadPeerObject } from '@/lib/peer/client';
import { verifyRemoteSha256 } from '@/lib/backup/verify-artifact';
import {
  commitRemotePartial,
  discardRemotePartial,
  fsyncDirectory,
  fsyncFile,
  partialArchiveName,
  sweepRemotePartials,
} from '@/lib/backup/partial-artifact';
import {
  formatS3ArtifactPath,
  headObjectSize,
  joinS3Key,
  parseS3ArtifactPath,
  uploadFile,
  type S3ProfileConfig,
} from '@/lib/s3';
import {
  connectToServer,
  getBackupTransportCapabilities,
  pushFileToRemote,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
  type Server,
} from '@/lib/ssh';
import { assertNotRestrictedShell } from '@/lib/ssh/restricted-shell';
import { constants as fsConstants } from 'fs';
import fs from 'fs/promises';
import type { SshSession } from '@/lib/ssh/session';
import path from 'path';

type ServerRow = typeof servers.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

function normalizeServer(server: ServerRow): Server {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

export type DirectLocalArtifact = {
  /** Write the streamed bytes here (inside the destination, same filesystem). */
  outputPath: string;
  /**
   * Rename into place and report exactly like landLocalFileArtifact's local
   * branch. Pass `sha256` when the producer already hashed the streamed bytes
   * (skips re-reading the whole partial file).
   */
  commit: (options?: { sha256?: string }) => Promise<LandLocalFileArtifactResult>;
  /** Remove the partial file; a no-op once committed. */
  discard: () => Promise<void>;
};

/**
 * Prepare a local destination to receive a streamed archive directly.
 *
 * Streaming to `os.tmpdir()` and then copying doubles the space needed and can
 * fill the host's (often tmpfs) `/tmp`; large database dumps and volume
 * archives go straight to `.<name>.<random>.partial` inside the destination
 * and are renamed when complete, so a runner reading the folder never sees a
 * half-written archive.
 */
export async function prepareDirectLocalArtifact(options: {
  localDestination: string;
  archiveName: string;
}): Promise<DirectLocalArtifact> {
  await fs.mkdir(options.localDestination, { recursive: true });
  const finalPath = path.join(options.localDestination, options.archiveName);
  const partialPath = path.join(
    options.localDestination,
    partialArchiveName(options.archiveName)
  );
  let committed = false;
  return {
    outputPath: partialPath,
    async commit(commitOptions?: { sha256?: string }) {
      const artifactSha256 =
        commitOptions?.sha256?.trim().toLowerCase() || (await sha256File(partialPath));
      const stats = await fs.stat(partialPath);
      // On disk before the rename: a power cut must never leave the final name
      // pointing at bytes that were still in the page cache.
      await fsyncFile(partialPath);
      await fs.rename(partialPath, finalPath);
      committed = true;
      await fsyncDirectory(options.localDestination);
      return {
        artifactPath: finalPath,
        usedMethod: 'file-local',
        stdout: `Archive: ${options.archiveName}\nLocal path: ${finalPath}\nSize: ${stats.size} bytes`,
        destSsh: null,
        artifactSha256,
        size: stats.size,
      };
    },
    async discard() {
      if (committed) return;
      await fs.rm(partialPath, { force: true }).catch(() => {});
    },
  };
}

export type LandLocalFileArtifactResult = {
  artifactPath: string;
  usedMethod: string;
  stdout: string;
  destSsh: SshSession | null;
  cleanupDestIdentity?: () => Promise<void>;
  mailboxPending?: boolean;
  artifactSha256?: string;
  /** Bytes the artifact occupies at the destination (landed archive/ciphertext or reused object). */
  size?: number;
  /** Pre-encryption hash, recorded so the next run can detect "unchanged". */
  sourceSha256?: string;
  uploadSkipped?: boolean;
  artifactUploadedAt?: Date;
};

/**
 * Land a single local file to local / server / S3 / peer destination.
 */
export async function landLocalFileArtifact(options: {
  localFilePath: string;
  archiveName: string;
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  localDestination?: string | null;
  remoteDestination?: string | null;
  destinationServer?: ServerRow | null;
  destSsh?: SshSession | null;
  s3DestProfile?: S3ProfileConfig | null;
  s3DestinationPrefix?: string | null;
  destinationPeer?: PeerRow | null;
  peerPrefix?: string;
  /** Cap uploads at this rate in KiB/s. Omitted/null = unlimited. */
  bandwidthLimitKbps?: number | null;
  /**
   * A non-versioned peer destination reuses one object key. Clear any
   * retention delete still queued for that key *before* the new object becomes
   * visible to the peer's sync worker, otherwise the worker can honor the old
   * delete, drop the just-staged bytes, and ACK it as if it were the old copy.
   */
  clearStalePeerDeletes?: boolean;
  /**
   * Skip the upload when the archive is unchanged since the previous delivered
   * run (non-versioned Bro/S3 only; the caller checks eligibility). Pass the
   * pre-encryption hash; for an unencrypted file the landed hash is used.
   */
  unchangedSkip?: {
    configId: string;
    historyId: string;
    encrypted: boolean;
    sourceSha256?: string | null;
    /** The destination keeps versions: match the previous run in any version folder. */
    versioned?: boolean;
  } | null;
  /** Abort the landing (run cancelled); network transfers are cancelled. */
  signal?: AbortSignal;
  /**
   * SHA-256 of the bytes at `localFilePath` when the producer/encrypter already
   * computed it (ciphertext hash when encrypted). Skips re-reading the file.
   */
  knownSha256?: string;
}): Promise<LandLocalFileArtifactResult> {
  const { localFilePath, archiveName, destinationKind } = options;
  options.signal?.throwIfAborted();
  const localSize = (await fs.stat(localFilePath)).size;
  const artifactSha256 =
    options.knownSha256?.trim().toLowerCase() || (await sha256File(localFilePath));
  const skipCtx = options.unchangedSkip ?? null;
  const sourceSha256 = skipCtx
    ? skipCtx.sourceSha256 || (skipCtx.encrypted ? undefined : artifactSha256)
    : undefined;
  const provenance = { sourceSha256, artifactUploadedAt: new Date() };
  /** Set when encryption alone blocked reuse, for the upload log. */
  let keyReuploadLog: string | null = null;

  async function reusable(artifactPath: string) {
    if (!skipCtx || !sourceSha256) return null;
    const { findReusableArtifactDecision, unchangedSkipReuploadLogLine } = await import(
      '@/lib/backup/unchanged-skip'
    );
    const decision = await findReusableArtifactDecision({
      configId: skipCtx.configId,
      currentHistoryId: skipCtx.historyId,
      sourceSha256,
      artifactPath,
      versioned: Boolean(skipCtx.versioned),
    });
    if (decision.reuploadReason) {
      keyReuploadLog = unchangedSkipReuploadLogLine(decision.reuploadReason);
    }
    return decision.reusable;
  }

  async function skippedResult(
    reused: NonNullable<Awaited<ReturnType<typeof reusable>>>,
    usedMethod: string
  ) {
    return {
      artifactPath: reused.artifactPath,
      usedMethod,
      stdout: [
        `Archive: ${archiveName}`,
        `Unchanged since the last upload (${reused.artifactUploadedAt.toISOString()}): upload skipped`,
        `Size: ${localSize} bytes`,
        `Source SHA-256: ${sourceSha256}`,
      ].join('\n'),
      destSsh: options.destSsh ?? null,
      artifactSha256: reused.artifactSha256,
      size: reused.artifactSize ?? localSize,
      sourceSha256,
      uploadSkipped: true,
      artifactUploadedAt: reused.artifactUploadedAt,
      mailboxPending: false,
    };
  }

  if (destinationKind === 'local') {
    if (!options.localDestination) {
      throw new Error('Local destination path is required');
    }
    // Never copy over the final name: a full disk or a killed process would
    // truncate the previous good archive (often the only copy).
    const landing = await prepareDirectLocalArtifact({
      localDestination: options.localDestination,
      archiveName,
    });
    try {
      await fs.copyFile(localFilePath, landing.outputPath, fsConstants.COPYFILE_EXCL);
      const copied = (await fs.stat(landing.outputPath)).size;
      if (copied !== localSize) {
        throw new Error(
          `Archive copy is incomplete: ${copied} of ${localSize} bytes written to ${options.localDestination}`
        );
      }
      options.signal?.throwIfAborted();
      const landed = await landing.commit({ sha256: artifactSha256 });
      return { ...landed, destSsh: options.destSsh ?? null };
    } catch (error) {
      await landing.discard();
      throw error;
    }
  }

  if (destinationKind === 'server') {
    if (!options.destinationServer || !options.remoteDestination) {
      throw new Error('Destination server is required');
    }
    let destSsh = options.destSsh;
    if (!destSsh) {
      destSsh = await connectToServer(normalizeServer(options.destinationServer));
    }
    const destKey = await resolvePrivateKeyForServer(normalizeServer(options.destinationServer));
    const { path: destKeyPath, cleanup: cleanupDestIdentity } =
      await writeTemporarySshIdentityFile(destKey);
    const { rsyncAvailable, scpAvailable, restrictedShell } =
      await getBackupTransportCapabilities(destSsh);
    assertNotRestrictedShell(restrictedShell);
    const remoteArchivePath = `${options.remoteDestination.replace(/\/+$/, '')}/${archiveName}`;
    // Upload under a temporary name, check it there and only then rename: an
    // interrupted or corrupted upload never replaces the previous good archive.
    const run = (command: string) => destSsh!.execCommand(command);
    await sweepRemotePartials(run, options.remoteDestination, archiveName);
    const remotePartialPath = `${options.remoteDestination.replace(/\/+$/, '')}/${partialArchiveName(archiveName)}`;
    let push: Awaited<ReturnType<typeof pushFileToRemote>>;
    let remoteCheck: Awaited<ReturnType<typeof verifyRemoteSha256>>;
    try {
      push = await pushFileToRemote({
        localPath: localFilePath,
        remotePath: remotePartialPath,
        toTemporaryName: true,
        username: options.destinationServer.username,
        host: options.destinationServer.host,
        port: options.destinationServer.port,
        identityKeyPath: destKeyPath,
        rsyncAvailable,
        scpAvailable,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        signal: options.signal,
      });
      // Re-read the landed bytes: rsync/scp report success even if the remote
      // disk silently truncated or the file was replaced. Password servers can
      // run this through the same control session.
      remoteCheck = await verifyRemoteSha256({
        run,
        remotePath: remotePartialPath,
        expectedSha256Hex: artifactSha256,
      });
      options.signal?.throwIfAborted();
      await commitRemotePartial(run, {
        partialPath: remotePartialPath,
        finalPath: remoteArchivePath,
        expectedSize: localSize,
      });
    } catch (error) {
      await discardRemotePartial(run, remotePartialPath);
      await cleanupDestIdentity().catch(() => {});
      throw error;
    }
    return {
      artifactPath: remoteArchivePath,
      usedMethod: 'file-push',
      stdout: [
        `Archive: ${archiveName}`,
        `Remote path: ${remoteArchivePath}`,
        push.stdout?.trim() ? `--- push stdout ---\n${push.stdout.trim()}` : '',
        remoteCheck.verified
          ? 'Verified: remote SHA-256 matches'
          : `Remote checksum not verified (${remoteCheck.reason})`,
      ]
        .filter(Boolean)
        .join('\n'),
      destSsh,
      cleanupDestIdentity,
      artifactSha256,
      size: localSize,
    };
  }

  if (destinationKind === 's3') {
    if (!options.s3DestProfile || options.s3DestinationPrefix == null) {
      throw new Error('S3 destination is required');
    }
    const key = joinS3Key(options.s3DestinationPrefix, archiveName);
    const artifactPath = formatS3ArtifactPath(options.s3DestProfile.bucket, key);
    const reused = await reusable(artifactPath);
    if (reused) {
      // History alone cannot tell that the object was deleted by hand, by a
      // lifecycle rule or with the bucket: upload again unless it is there.
      const reusedKey = parseS3ArtifactPath(reused.artifactPath)?.key;
      const storedSize = reusedKey
        ? await headObjectSize(options.s3DestProfile, reusedKey, { signal: options.signal })
        : null;
      if (storedSize !== null && storedSize === reused.artifactSize) {
        return skippedResult(reused, 'file-s3-unchanged');
      }
    }
    const uploaded = await uploadFile(options.s3DestProfile, localFilePath, key, {
      sha256Hex: artifactSha256,
      bandwidthLimitKbps: options.bandwidthLimitKbps,
      signal: options.signal,
    });
    const verificationLine =
      uploaded.verification === 'checksum'
        ? `Verified: S3 SHA-256 checksum ok (size ${uploaded.size} bytes)`
        : uploaded.verification === 'size'
          ? `S3 provider does not support checksums; verified by size only (${uploaded.size} bytes)`
          : `Landed S3 object size could not be read back (no read permission or no size reported); upload not re-checked (${uploaded.size} bytes)`;
    return {
      artifactPath,
      usedMethod: 'file-s3',
      stdout: [
        `Archive: ${archiveName}`,
        `S3: ${artifactPath}`,
        `Size: ${uploaded.size} bytes`,
        verificationLine,
        ...(keyReuploadLog ? [keyReuploadLog] : []),
      ].join('\n'),
      destSsh: options.destSsh ?? null,
      artifactSha256,
      size: uploaded.size,
      ...provenance,
    };
  }

  if (destinationKind === 'peer') {
    if (!options.destinationPeer) {
      throw new Error('Destination peer is required');
    }
    // Drop empty segments (a doubled slash in the user's path) so the peer key
    // never fails the store's key validation.
    const prefix = (options.peerPrefix || '')
      .split('/')
      .filter((segment) => segment !== '')
      .join('/');
    const objectKey = prefix ? `${prefix}/${archiveName}` : archiveName;
    const peer = options.destinationPeer;
    if (peer.status !== 'active') {
      throw new Error(
        `Peer "${peer.name}" is ${peer.status}; re-pair before backing up to it`
      );
    }
    const transport = peer.transport === 'direct' ? 'direct' : 'mailbox';
    const reused = await reusable(`peer://${peer.id}/${objectKey}`);
    if (reused) return skippedResult(reused, 'file-peer-unchanged');

    if (transport === 'direct') {
      const uploaded = await uploadPeerObject(peer, objectKey, localFilePath, {
        sha256Hex: artifactSha256,
        bandwidthLimitKbps: options.bandwidthLimitKbps,
        signal: options.signal,
      });
      return {
        artifactPath: `peer://${peer.id}/${objectKey}`,
        usedMethod: 'file-peer',
        stdout: [
          `Archive: ${archiveName}`,
          `Peer: ${peer.name}`,
          `Object: ${objectKey}`,
          `Size: ${uploaded.size} bytes`,
          uploaded.checksumVerified
            ? 'Verified: peer accepted the SHA-256 digest'
            : 'Peer does not support upload checksums; verified by size only',
          ...(keyReuploadLog ? [keyReuploadLog] : []),
        ].join('\n'),
        destSsh: options.destSsh ?? null,
        artifactSha256,
        size: uploaded.size,
        ...provenance,
      };
    }

    const { writeStagedObject, assertStagingQuota } = await import('@/lib/peer/staging');
    const { withPeerLock } = await import('@/lib/peer/peer-lock');
    const localStat = await fs.stat(localFilePath);
    // The ACK route also takes this lock around digest → clear → delete. That
    // serializes a late ACK for the previous bytes against this overwrite, so
    // it can neither delete the new staging file nor be mistaken for its ACK.
    const staged = await withPeerLock(peer.id, async () => {
      // Clear a delete queued for this reused key *before* the new bytes exist,
      // so a late ACK for the old copy becomes a no-op. Lock already held:
      // use the unlocked variant (the lock is not reentrant).
      const { clearPeerDeletesForNewLandingUnlocked } = await import('@/lib/peer/retention');
      await clearPeerDeletesForNewLandingUnlocked(peer.id, objectKey);
      await assertStagingQuota({
        peerId: peer.id,
        quotaBytes: peer.quotaBytes,
        additionalBytes: localStat.size,
        replacingObjectKey: objectKey,
      });
      return writeStagedObject(peer.id, objectKey, localFilePath);
    });
    return {
      artifactPath: `peer://${peer.id}/${objectKey}`,
      usedMethod: 'file-peer-mailbox',
      mailboxPending: true,
      artifactSha256: staged.sha256,
      size: staged.size,
      ...provenance,
      stdout: [
        `Archive: ${archiveName}`,
        `Peer: ${peer.name}`,
        `Object: ${objectKey}`,
        `Size: ${staged.size} bytes`,
        `SHA-256: ${staged.sha256}`,
        `Mailbox: staged locally — waiting for bro to pull and ACK (not yet stored on peer)`,
        ...(keyReuploadLog ? [keyReuploadLog] : []),
      ].join('\n'),
      destSsh: options.destSsh ?? null,
    };
  }

  throw new Error(`Unsupported destination kind: ${destinationKind}`);
}
