/**
 * Health of the cached bare mirror and of what a mirror cannot contain.
 *
 * A fetch never re-reads old objects, so damage to the cache (bit rot, a crash)
 * would be archived as a success on every run. Each run walks all commits and
 * trees from every ref (file contents are only checked for existence) and
 * re-reads the packs against their own checksum when they are small enough;
 * every week, and after an interrupted update, `git fsck --full` re-reads and
 * re-hashes everything.
 */
import { createHash } from 'crypto';
import { createReadStream, promises as fs } from 'fs';
import path from 'path';

export type GitRunner = (args: string[]) => Promise<{ stdout: string; stderr: string }>;

export const FULL_MIRROR_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const FULL_CHECK_MARKER = '.last-full-check';

export class MirrorDamagedError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'MirrorDamagedError';
  }
}

type GitError = Error & {
  code?: unknown;
  signal?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  gitTimedOut?: boolean;
};

function firstLine(lines: string[]): string {
  return (lines[0] ?? 'unreadable objects').replace(/\s+/g, ' ').slice(0, 300);
}

function outputLines(error: GitError): string[] {
  return `${error.stderr ?? ''}\n${error.stdout ?? ''}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** git ran to the end and reported a problem (not a kill, a cancel or a missing binary). */
function isGitVerdict(error: GitError): boolean {
  return typeof error.code === 'number' && !error.signal && !error.gitTimedOut;
}

function timeoutWarning(error: GitError, check: string): string | null {
  return error.gitTimedOut
    ? `WARNING: the ${check} of the Git mirror did not finish in time, so damage in the cached copy could go unnoticed (${error.message})`
    : null;
}

/** Throws {@link MirrorDamagedError}; returns a log line when it could not finish. */
export async function assertMirrorConnected(git: GitRunner): Promise<string | null> {
  try {
    await git(['rev-list', '--objects', '--all', '--quiet']);
    return null;
  } catch (cause) {
    const error = cause as GitError;
    const warning = timeoutWarning(error, 'connectivity check');
    if (warning) return warning;
    if (!isGitVerdict(error)) throw error;
    throw new MirrorDamagedError(firstLine(outputLines(error)));
  }
}

/** Above this many pack bytes only the weekly `git fsck` reads everything. */
export const PACK_CHECKSUM_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Every pack ends with the hash of all bytes before it, so one sequential read
 * finds rotten file contents that the connectivity walk cannot see.
 */
export async function assertPackChecksums(
  mirrorDir: string,
  options: { signal?: AbortSignal; maxBytes?: number } = {}
): Promise<void> {
  const packDir = path.join(mirrorDir, 'objects', 'pack');
  const packs: Array<{ name: string; size: number }> = [];
  for (const name of await fs.readdir(packDir)) {
    if (!/^pack-[0-9a-f]+\.pack$/.test(name)) continue;
    packs.push({ name, size: (await fs.stat(path.join(packDir, name))).size });
  }
  const total = packs.reduce((sum, pack) => sum + pack.size, 0);
  if (total > (options.maxBytes ?? PACK_CHECKSUM_MAX_BYTES)) return;
  const config = await fs.readFile(path.join(mirrorDir, 'config'), 'utf8');
  const algorithm = /^\s*objectformat\s*=\s*sha256\s*$/im.test(config) ? 'sha256' : 'sha1';
  const hashBytes = algorithm === 'sha256' ? 32 : 20;
  for (const { name, size } of packs) {
    const hash = createHash(algorithm);
    let trailer = Buffer.alloc(0);
    if (size > hashBytes) {
      const stream = createReadStream(path.join(packDir, name), {
        highWaterMark: 1024 * 1024,
        signal: options.signal,
      });
      let seen = 0;
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        const bodyLeft = Math.max(0, size - hashBytes - seen);
        hash.update(chunk.subarray(0, bodyLeft));
        trailer = Buffer.concat([trailer, chunk.subarray(bodyLeft)]);
        seen += chunk.length;
      }
    }
    if (!hash.digest().equals(trailer)) {
      throw new MirrorDamagedError(`${name} does not match its checksum`);
    }
  }
}

/**
 * fsck also complains about odd but intact objects that old repositories carry
 * for good (`error in commit <id>: badTimezone: …`). Cloning again cannot fix
 * those and nothing is lost, so they are not damage.
 */
const FORMAT_COMPLAINT = /^(?:error|warning) in \w+ [0-9a-f]{40,64}: \w+/;
const HARMLESS = /^(?:notice|dangling|unreachable|hint)\b/;

export async function fullMirrorCheck(git: GitRunner): Promise<string | null> {
  try {
    await git(['fsck', '--full', '--no-dangling', '--no-progress']);
    return null;
  } catch (cause) {
    const error = cause as GitError;
    const warning = timeoutWarning(error, 'full integrity check');
    if (warning) return warning;
    if (!isGitVerdict(error)) throw error;
    const lines = outputLines(error);
    const damage = lines.filter((line) => !FORMAT_COMPLAINT.test(line) && !HARMLESS.test(line));
    if (damage.length === 0 && lines.length > 0) return null;
    throw new MirrorDamagedError(firstLine(damage));
  }
}

export async function fullMirrorCheckDue(keyDir: string, now = Date.now()): Promise<boolean> {
  try {
    const at = Number((await fs.readFile(path.join(keyDir, FULL_CHECK_MARKER), 'utf8')).trim());
    return !(at > 0 && at <= now && now - at < FULL_MIRROR_CHECK_INTERVAL_MS);
  } catch {
    return true;
  }
}

export async function recordFullMirrorCheck(keyDir: string, now = Date.now()): Promise<void> {
  await fs.writeFile(path.join(keyDir, FULL_CHECK_MARKER), `${now}\n`).catch(() => undefined);
}

/**
 * A mirror holds Git objects only. Say so when the default branch relies on
 * content stored elsewhere; best effort, never fails a run.
 */
export async function describeMissingContent(git: GitRunner): Promise<string[]> {
  const warnings: string[] = [];
  const lfs = await git([
    'grep',
    '-l',
    '-E',
    '^[^#]*[[:space:]]filter=lfs([[:space:]]|$)',
    'HEAD',
    '--',
    ':(glob)**/.gitattributes',
  ]).catch(() => null);
  if (lfs?.stdout.trim()) {
    warnings.push(
      'WARNING: this repository uses Git LFS. The backup holds the LFS pointer files, not the large files themselves; back those up separately (for example "git lfs fetch --all" into a folder that has its own backup).'
    );
  }
  const modules = await git(['ls-tree', '--name-only', 'HEAD', '.gitmodules']).catch(() => null);
  if (modules?.stdout.trim()) {
    warnings.push(
      'WARNING: this repository has submodules. Only their URLs and commit ids are in this backup; add each submodule repository as its own Git backup.'
    );
  }
  return warnings;
}
