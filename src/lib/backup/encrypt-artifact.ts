import { execFile } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  ageEncryptedFileName,
  encryptLocalFile,
} from '@/lib/crypto/files';
import { requireEncryptRecipients } from '@/lib/crypto/keys';
import { sha256File } from '@/lib/peer/digest';
import {
  verifyArchiveSelfTest,
  type ArchiveSelfTestResult,
} from '@/lib/backup/verify-artifact';

const execFileAsync = promisify(execFile);

/**
 * If encryption is enabled, encrypt a local file and return the `.age` path + name.
 * Caller owns cleanup of returned `encryptedPath` when it differs from input.
 */
export async function maybeEncryptLocalArtifact(options: {
  enableEncryption: boolean;
  localPath: string;
  archiveName: string;
  signal?: AbortSignal;
}): Promise<{
  localPath: string;
  archiveName: string;
  encrypted: boolean;
  /** Temp encrypted file to delete after land (null if not encrypted or in-place sibling kept by caller) */
  cleanupPath: string | null;
}> {
  if (!options.enableEncryption) {
    return {
      localPath: options.localPath,
      archiveName: options.archiveName,
      encrypted: false,
      cleanupPath: null,
    };
  }

  options.signal?.throwIfAborted();
  const recipients = await requireEncryptRecipients();
  const encName = ageEncryptedFileName(options.archiveName);
  const encPath = path.join(path.dirname(options.localPath), encName);
  await encryptLocalFile(options.localPath, recipients, encPath, {
    signal: options.signal,
  });
  return {
    localPath: encPath,
    archiveName: encName,
    encrypted: true,
    cleanupPath: encPath,
  };
}

/** Tar a local directory (or file) to a .tar.gz then optionally encrypt. */
export async function packLocalPathArchive(options: {
  sourcePath: string;
  archiveBaseName: string;
  enableEncryption: boolean;
  excludePatterns?: string[];
  /** Hash the tarball before encryption (unchanged-upload detection). */
  hashSource?: boolean;
  signal?: AbortSignal;
}): Promise<{
  localPath: string;
  archiveName: string;
  encrypted: boolean;
  tmpDir: string;
  sourceSha256?: string;
  selfTest: ArchiveSelfTestResult | null;
}> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-enc-'));
  const tarName = `${options.archiveBaseName}.tar.gz`;
  const tarPath = path.join(tmpDir, tarName);

  const excludeArgs: string[] = [];
  for (const pattern of options.excludePatterns || []) {
    const p = pattern.trim();
    if (p) excludeArgs.push(`--exclude=${p}`);
  }

  const resolved = path.resolve(options.sourcePath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);

  try {
    options.signal?.throwIfAborted();
    await execFileAsync(
      'tar',
      ['-czf', tarPath, ...excludeArgs, '-C', parent, base],
      { maxBuffer: 10 * 1024 * 1024, ...(options.signal ? { signal: options.signal } : {}) }
    );

    // Fail here, on the plaintext, rather than landing/encrypting a truncated tar.
    const selfTest = await verifyArchiveSelfTest(tarPath, tarName);
    const sourceSha256 = options.hashSource ? await sha256File(tarPath) : undefined;

    if (!options.enableEncryption) {
      return {
        localPath: tarPath,
        archiveName: tarName,
        encrypted: false,
        tmpDir,
        sourceSha256,
        selfTest,
      };
    }

    const encrypted = await maybeEncryptLocalArtifact({
      enableEncryption: true,
      localPath: tarPath,
      archiveName: tarName,
      signal: options.signal,
    });

    return {
      localPath: encrypted.localPath,
      archiveName: encrypted.archiveName,
      encrypted: true,
      tmpDir,
      sourceSha256,
      selfTest,
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
