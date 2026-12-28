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
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { remotePathShellWord, shellSingleQuote } from '@/lib/ssh/rsync';
import {
  archiveSelfTestKind,
  createArtifactInspector,
  type ArchiveSelfTestKind,
  type ArchiveSelfTestResult,
} from './artifact-inspect';
import { REMOTE_STANDARD_PATH } from '@/lib/ssh/remote-path';

export type { ArchiveSelfTestKind, ArchiveSelfTestResult };
export { archiveSelfTestKind };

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
  if (!archiveSelfTestKind(archiveName)) return null;
  const inspector = createArtifactInspector(archiveName);
  const discard = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  await pipeline(createReadStream(filePath), inspector, discard);
  const { selfTest } = await inspector.result();
  return selfTest;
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
  return `${REMOTE_STANDARD_PATH} sh -c ${shellSingleQuote(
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
