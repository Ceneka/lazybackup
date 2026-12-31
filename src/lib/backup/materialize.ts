import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { maybeEncryptLocalArtifact, packLocalPathArchive } from '@/lib/backup/encrypt-artifact';
import {
  getBackupTransportCapabilities,
  pullFileFromRemote,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
  type Server,
} from '@/lib/ssh';
import { assertNotRestrictedShell } from '@/lib/ssh/restricted-shell';
import type { SshSession } from '@/lib/ssh/session';
import { sha256File } from '@/lib/peer/digest';

/**
 * Ensure we have a local (optionally encrypted) file ready to land.
 * Pulls from remote when needed.
 *
 * Encryption still costs one plaintext read (age reads the file and writes the
 * ciphertext, hashing it on the way), and a remote upload/rsync then reads the
 * ciphertext once more to send it — those two passes are inherent; hashing and
 * the self-test no longer add reads because the producer computed them while
 * writing.
 */
export async function materializeLocalArtifact(options: {
  enableEncryption: boolean;
  archiveName: string;
  /** Local path to packed file, if already local */
  localPath?: string | null;
  /** Remote path when packed on a server */
  remotePath?: string | null;
  sourceServer?: Server | null;
  sourceSsh?: SshSession | null;
  /** Hash the archive before encryption (unchanged-upload detection). */
  hashSource?: boolean;
  /** Run history row whose snapshot records the recipients actually used. */
  historyId?: string | null;
  /** Known SHA-256 of a local plaintext input (skips re-reading before encryption). */
  knownSourceSha256?: string;
  /** Abort the pull/encrypt (run cancelled). */
  signal?: AbortSignal;
}): Promise<{
  localPath: string;
  archiveName: string;
  encrypted: boolean;
  /** SHA-256 of the archive before encryption, when `hashSource` was set. */
  sourceSha256?: string;
  /** SHA-256 of the returned `localPath` file (ciphertext when encrypted). */
  artifactSha256?: string;
  tmpPaths: string[];
  cleanupIdentity?: () => Promise<void>;
}> {
  const tmpPaths: string[] = [];
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let localPath = options.localPath || null;

  if (!localPath) {
    if (!options.remotePath || !options.sourceServer || !options.sourceSsh) {
      throw new Error('Cannot materialize artifact: missing remote path or source server');
    }
    options.signal?.throwIfAborted();
    const privateKey = await resolvePrivateKeyForServer(options.sourceServer);
    const { path: keyPath, cleanup } = await writeTemporarySshIdentityFile(privateKey);
    cleanupIdentity = cleanup;
    const { rsyncAvailable, scpAvailable, restrictedShell } =
      await getBackupTransportCapabilities(options.sourceSsh);
    assertNotRestrictedShell(restrictedShell);
    localPath = path.join(
      os.tmpdir(),
      `lazybackup-mat-${Date.now()}-${path.basename(options.archiveName)}`
    );
    await pullFileFromRemote({
      remotePath: options.remotePath,
      localPath,
      username: options.sourceServer.username,
      host: options.sourceServer.host,
      port: options.sourceServer.port,
      identityKeyPath: keyPath,
      rsyncAvailable,
      scpAvailable,
      signal: options.signal,
    });
    tmpPaths.push(localPath);
  }

  // A caller-supplied local file was already hashed by its producer; a file we
  // just rsynced/scp'd has to be read once here.
  const knownSource = options.localPath ? options.knownSourceSha256 : undefined;
  const sourceSha256 = options.hashSource
    ? (knownSource ?? (await sha256File(localPath)))
    : undefined;

  const encrypted = await maybeEncryptLocalArtifact({
    enableEncryption: options.enableEncryption,
    localPath,
    archiveName: options.archiveName,
    signal: options.signal,
    historyId: options.historyId,
    knownSourceSha256: sourceSha256 ?? knownSource,
  });
  if (encrypted.cleanupPath && encrypted.cleanupPath !== localPath) {
    tmpPaths.push(encrypted.cleanupPath);
  }

  return {
    localPath: encrypted.localPath,
    archiveName: encrypted.archiveName,
    encrypted: encrypted.encrypted,
    sourceSha256,
    artifactSha256:
      encrypted.artifactSha256 ?? (encrypted.encrypted ? undefined : sourceSha256),
    tmpPaths,
    cleanupIdentity,
  };
}

export { packLocalPathArchive };
