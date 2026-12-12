/**
 * Backup-time integrity checks.
 *
 * A backup is only as good as the bytes that actually landed. These helpers
 * (1) self-test a freshly packed archive before it is landed/encrypted, and
 * (2) re-read the checksum of a file pushed to an SSH destination, so a
 * corrupted archive fails the run instead of surfacing on restore day.
 *
 * Everything is streaming: volume archives can be many gigabytes and must not
 * be buffered in memory (or written to a temp copy).
 */
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import { extract } from 'tar-stream';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';

export type ArchiveSelfTestKind = 'gzip' | 'tar.gz';

export type ArchiveSelfTestResult = {
  kind: ArchiveSelfTestKind;
  /** Compressed size of the tested file. */
  bytes: number;
  /** Tar member count for `.tar.gz`; null for a plain gzip stream. */
  members: number | null;
};

/**
 * Which integrity test applies to an archive name. Encrypted archives
 * (`.age`) are skipped: the plaintext is tested before encryption.
 */
export function archiveSelfTestKind(archiveName: string): ArchiveSelfTestKind | null {
  const lower = archiveName.trim().toLowerCase().replace(/\.partial$/, '');
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.gz')) return 'gzip';
  return null;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * Stream the whole gzip file through zlib and discard the output. A truncated
 * or corrupt member rejects; the file is never buffered.
 */
async function gunzipWholeFile(filePath: string): Promise<void> {
  await pipeline(
    createReadStream(filePath),
    createGunzip(),
    new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    })
  );
}

/**
 * Walk every tar header in streaming (data is discarded) so a tar truncated
 * mid-entry fails instead of looking like a valid archive. No member list is
 * kept: huge volume archives are fine.
 */
async function walkTarGzMembers(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let members = 0;
    const source = createReadStream(filePath);
    const gunzip = createGunzip();
    const parser = extract();

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      source.destroy();
      gunzip.destroy();
      parser.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    source.on('error', fail);
    gunzip.on('error', fail);
    parser.on('error', fail);
    parser.on('entry', (_header, stream, next) => {
      members += 1;
      stream.on('error', fail);
      stream.on('end', () => next());
      stream.resume();
    });
    parser.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(members);
    });

    source.pipe(gunzip).pipe(parser);
  });
}

/**
 * Self-test a packed archive (`gzip` or `tar.gz`). Returns null for names that
 * are not testable here (encrypted `.age`, rsync trees, unknown files).
 *
 * Throws `Archive self-test failed: …` so the run aborts before landing.
 */
export async function verifyArchiveSelfTest(
  filePath: string,
  archiveName: string
): Promise<ArchiveSelfTestResult | null> {
  const kind = archiveSelfTestKind(archiveName);
  if (!kind) return null;
  const { size } = await fs.stat(filePath);
  try {
    if (kind === 'tar.gz') {
      const members = await walkTarGzMembers(filePath);
      return { kind, bytes: size, members };
    }
    await gunzipWholeFile(filePath);
    return { kind, bytes: size, members: null };
  } catch (error) {
    throw new Error(`Archive self-test failed: ${describeError(error)}`);
  }
}

export function formatArchiveSelfTest(result: ArchiveSelfTestResult): string {
  const details: string[] = [result.kind];
  if (result.members !== null) {
    details.push(`${result.members} member${result.members === 1 ? '' : 's'}`);
  }
  details.push(`${result.bytes} bytes`);
  return `Verified: archive self-test ok (${details.join(', ')})`;
}

/** Printed by the remote script when neither checksum tool exists. */
export const REMOTE_SHA256_NO_TOOL = '__lazybackup_no_sha256_tool__';

/**
 * POSIX `sh` snippet that hashes one path with `sha256sum`, falling back to
 * macOS `shasum -a 256`. The path is passed as a positional argument so no
 * user content is interpolated into the script itself.
 */
export function buildRemoteSha256Command(remotePath: string): string {
  const script = [
    'if command -v sha256sum >/dev/null 2>&1; then sha256sum -- "$1";',
    'elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -- "$1";',
    `else echo ${REMOTE_SHA256_NO_TOOL}; fi`,
  ].join(' ');
  return `PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" sh -c ${shellSingleQuote(
    script
  )} sh ${remotePathShellWord(remotePath)}`;
}

/**
 * Extract the digest from `sha256sum` / `shasum -a 256` output
 * (`<hex>  <path>`; GNU prefixes a backslash when it escapes the file name).
 */
export function parseSha256SumOutput(stdout: string): string | null {
  for (const line of stdout.split('\n')) {
    const match = /^\\?([0-9a-fA-F]{64})(?:\s|$)/.exec(line.trim());
    if (match) return match[1].toLowerCase();
  }
  return null;
}

export type RemoteChecksumVerification =
  | { verified: true; sha256: string }
  | { verified: false; reason: string };

export type RemoteCommandRunner = (command: string) => Promise<{
  code?: number | null;
  stdout: string;
  stderr: string;
}>;

/**
 * Hash a file on the destination host through the existing control session and
 * compare it with the sha of the bytes we pushed. A mismatch throws (the run
 * fails); a missing checksum tool is reported so the caller can log it and
 * continue.
 */
export async function verifyRemoteSha256(options: {
  run: RemoteCommandRunner;
  remotePath: string;
  expectedSha256Hex: string;
}): Promise<RemoteChecksumVerification> {
  const result = await options.run(buildRemoteSha256Command(options.remotePath));
  const actual = parseSha256SumOutput(result.stdout);
  if (!actual) {
    if (result.stdout.includes(REMOTE_SHA256_NO_TOOL)) {
      return { verified: false, reason: 'no sha256sum/shasum' };
    }
    const detail = (result.stderr || result.stdout)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    return {
      verified: false,
      reason: detail
        ? `checksum command failed (${detail})`
        : `checksum command failed (exit ${result.code ?? 'unknown'})`,
    };
  }
  const expected = options.expectedSha256Hex.trim().toLowerCase();
  if (actual !== expected) {
    throw new Error(
      `Remote artifact checksum mismatch: expected ${expected}, the destination has ${actual}`
    );
  }
  return { verified: true, sha256: actual };
}
