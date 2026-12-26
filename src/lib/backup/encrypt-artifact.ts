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
import type { ArchiveSelfTestResult } from '@/lib/backup/verify-artifact';
import {
  createArtifactInspector,
  type ArtifactInspection,
} from '@/lib/backup/artifact-inspect';
import { streamCommandOutputToFile } from '@/lib/ssh/stream-command';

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
  const recipients = await requireEncryptRecipients();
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

const escapeGlob = (value: string) => value.replace(/[\\*?[\]]/g, '\\$&');

/**
 * tar arguments that leave out exactly one folder of the source. A tar pattern
 * also matches the same path deeper in the tree. GNU tar can anchor it; BusyBox
 * tar cannot, so there the run fails if such a deeper folder exists instead of
 * silently leaving it out of the backup.
 */
async function excludeFolderArgs(sourceDir: string, folder: string): Promise<string[]> {
  const base = path.basename(sourceDir);
  const exclude = `--exclude=${escapeGlob(`${base}/${folder}`)}`;
  const gnu = await execFileAsync('tar', ['--version']).then(
    ({ stdout }) => stdout.includes('GNU tar'),
    () => false
  );
  if (gnu) return ['--anchored', exclude, '--no-anchored'];

  const root = escapeGlob(sourceDir);
  const found = await execFileAsync(
    'find',
    [
      sourceDir,
      '-path', `${root}/${escapeGlob(folder)}`, '-prune',
      '-o', '-path', `${root}*/${escapeGlob(`${base}/${folder}`)}`, '-print', '-prune',
    ],
    { maxBuffer: 16 * 1024 * 1024 }
  ).catch((error: { code?: unknown; stdout?: string }) => {
    // Unreadable or vanished entries: tar reports those itself.
    if (typeof error.code === 'number') return { stdout: error.stdout ?? '' };
    throw error;
  });
  const deeper = found.stdout.split('\n')[0];
  if (deeper) {
    throw new Error(
      `The backup destination "${path.join(sourceDir, folder)}" is inside the source, and tar on this host cannot leave it out without also leaving out "${deeper}". Move the destination outside the source.`
    );
  }
  return [exclude];
}

/** Tar a local directory (or file) to a .tar.gz then optionally encrypt. */
export async function packLocalPathArchive(options: {
  sourcePath: string;
  archiveBaseName: string;
  enableEncryption: boolean;
  excludePatterns?: string[];
  /** One folder to leave out, relative to the source (the backup destination itself). */
  excludeFolder?: string | null;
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
  /** Hash + self-test computed on the streamed tar bytes (single pass). */
  inspection: ArtifactInspection;
  /** SHA-256 of the returned `localPath` file (ciphertext when encrypted). */
  artifactSha256: string;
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
    if (options.excludeFolder) {
      excludeArgs.push(...(await excludeFolderArgs(resolved, options.excludeFolder)));
    }
    const inspector = createArtifactInspector(tarName);
    await streamCommandOutputToFile({
      argv: ['tar', '-czf', '-', ...excludeArgs, '-C', parent, base],
      outputPath: tarPath,
      signal: options.signal,
      outputTransform: inspector,
      label: 'Path archive pack',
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
        inspection,
        artifactSha256: inspection.sha256,
      };
    }

    const encrypted = await maybeEncryptLocalArtifact({
      enableEncryption: true,
      localPath: tarPath,
      archiveName: tarName,
      signal: options.signal,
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
      inspection,
      artifactSha256: encrypted.artifactSha256,
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
