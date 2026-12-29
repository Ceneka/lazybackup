import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  ageEncryptedFileName,
  encryptLocalFile,
} from '@/lib/crypto/files';
import { resolveEncryptRecipientsForHistory } from '@/lib/backup/encryption-snapshot';
import type { ArchiveSelfTestResult } from '@/lib/backup/verify-artifact';
import {
  createArtifactInspector,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { writeLocalPathArchive } from '@/lib/backup/path-archive';

/**
 * If encryption is enabled, encrypt a local file and return the `.age` path + name.
 * Caller owns cleanup of returned `encryptedPath` when it differs from input.
 */
export async function maybeEncryptLocalArtifact(options: {
  enableEncryption: boolean;
  localPath: string;
  archiveName: string;
  signal?: AbortSignal;
  /** Run history row whose snapshot records the recipients actually used. */
  historyId?: string | null;
  /** Known SHA-256 of the plaintext (returned as `sourceSha256`, never re-read). */
  knownSourceSha256?: string;
}): Promise<{
  localPath: string;
  archiveName: string;
  encrypted: boolean;
  /** Temp encrypted file to delete after land (null if not encrypted or in-place sibling kept by caller) */
  cleanupPath: string | null;
  /** SHA-256 of the plaintext when `knownSourceSha256` was provided. */
  sourceSha256?: string;
  /** SHA-256 of the returned `localPath` file (ciphertext when encrypted, hashed while writing). */
  artifactSha256?: string;
}> {
  if (!options.enableEncryption) {
    return {
      localPath: options.localPath,
      archiveName: options.archiveName,
      encrypted: false,
      cleanupPath: null,
      sourceSha256: options.knownSourceSha256,
      artifactSha256: options.knownSourceSha256,
    };
  }

  options.signal?.throwIfAborted();
  const recipients = await resolveEncryptRecipientsForHistory(options.historyId);
  const encName = ageEncryptedFileName(options.archiveName);
  const encPath = path.join(path.dirname(options.localPath), encName);
  const encrypted = await encryptLocalFile(options.localPath, recipients, encPath, {
    signal: options.signal,
  });
  return {
    localPath: encPath,
    archiveName: encName,
    encrypted: true,
    cleanupPath: encPath,
    sourceSha256: options.knownSourceSha256,
    artifactSha256: encrypted.sha256,
  };
}

/**
 * Tar a local directory (or file) to a .tar.gz then optionally encrypt.
 *
 * The members come from the source listing and the deterministic tar writer
 * (`path-archive.ts`), so excludes mean the same as in every other mode and
 * never match the source folder's own name.
 */
export async function packLocalPathArchive(options: {
  sourcePath: string;
  archiveBaseName: string;
  enableEncryption: boolean;
  excludePatterns?: string[];
  /** Hash the tarball before encryption (unchanged-upload detection). */
  hashSource?: boolean;
  /** Run history row whose snapshot records the recipients actually used. */
  historyId?: string | null;
  signal?: AbortSignal;
}): Promise<{
  localPath: string;
  archiveName: string;
  encrypted: boolean;
  tmpDir: string;
  sourceSha256?: string;
  selfTest: ArchiveSelfTestResult | null;
  /** Lines for the run log (skipped/changed files). */
  warnings: string[];
  /** Hash + self-test computed on the streamed tar bytes (single pass). */
  inspection: ArtifactInspection;
  /** SHA-256 of the returned `localPath` file (ciphertext when encrypted). */
  artifactSha256: string;
}> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-enc-'));
  const tarName = `${options.archiveBaseName}.tar.gz`;
  const tarPath = path.join(tmpDir, tarName);

  const rootName = path.basename(path.resolve(options.sourcePath)) || options.archiveBaseName;

  try {
    options.signal?.throwIfAborted();
    const inspector = createArtifactInspector(tarName);
    const { warnings } = await writeLocalPathArchive({
      sourcePath: options.sourcePath,
      rootName,
      excludePatterns: options.excludePatterns ?? [],
      outputPath: tarPath,
      inspector,
      signal: options.signal,
    });

    // Fail here, on the plaintext, rather than landing/encrypting a truncated tar.
    const inspection = await inspector.result();
    const selfTest = inspection.selfTest;
    const sourceSha256 = options.hashSource ? inspection.sha256 : undefined;

    if (!options.enableEncryption) {
      return {
        localPath: tarPath,
        archiveName: tarName,
        encrypted: false,
        tmpDir,
        sourceSha256,
        selfTest,
        warnings,
        inspection,
        artifactSha256: inspection.sha256,
      };
    }

    const encrypted = await maybeEncryptLocalArtifact({
      enableEncryption: true,
      localPath: tarPath,
      archiveName: tarName,
      signal: options.signal,
      historyId: options.historyId,
      knownSourceSha256: inspection.sha256,
    });
    if (!encrypted.artifactSha256) {
      throw new Error('Encrypted artifact SHA-256 was not computed');
    }

    return {
      localPath: encrypted.localPath,
      archiveName: encrypted.archiveName,
      encrypted: true,
      tmpDir,
      sourceSha256,
      selfTest,
      warnings,
      inspection,
      artifactSha256: encrypted.artifactSha256,
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
