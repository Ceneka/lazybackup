import { execFile } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { expandLocalPath, instanceDataDir } from '@/lib/backup/local-paths';
import { writeTemporarySshIdentityFile } from '@/lib/ssh';
import type { ArtifactInspection } from '@/lib/backup/artifact-inspect';
import { packGitMirrorTar } from './mirror-tar';
import {
  assertMirrorConnected,
  assertPackChecksums,
  describeMissingContent,
  fullMirrorCheck,
  fullMirrorCheckDue,
  MirrorDamagedError,
  recordFullMirrorCheck,
  type GitRunner,
} from './mirror-health';
import { sshGitEnv, withoutRepoGitEnv } from './ssh-env';

const execFileAsync = promisify(execFile);

/** Connection-only probes (Settings → test): fail in ~20 s on a black-holed host. */
export const GIT_LS_REMOTE_TIMEOUT_MS = 20_000;
/** A full mirror of a large repo can legitimately take minutes. */
export const GIT_CLONE_TIMEOUT_MS = 15 * 60 * 1000;
/** Local plumbing (show-ref) and anything without a specific ceiling. */
export const GIT_DEFAULT_TIMEOUT_MS = 120_000;

export type ParsedGitUrl = {
  scheme: 'ssh' | 'https' | 'http';
  host: string;
  port: number;
  url: string;
};

const SCP_LIKE = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(.+)$/;

export function parseGitUrl(raw: string): ParsedGitUrl {
  const url = raw.trim();
  if (!url) {
    throw new Error('Git URL is required');
  }
  if (/[\r\n\0]/.test(url)) {
    throw new Error('Git URL contains invalid characters');
  }

  if (/^https?:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Invalid Git URL');
    }
    if (parsed.username || parsed.password) {
      throw new Error('Git HTTPS URLs with embedded credentials are not supported');
    }
    const scheme = parsed.protocol === 'http:' ? 'http' : 'https';
    const port = parsed.port ? Number(parsed.port) : scheme === 'http' ? 80 : 443;
    return { scheme, host: parsed.hostname, port, url };
  }

  if (url.startsWith('ssh://')) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('Invalid Git SSH URL');
    }
    return {
      scheme: 'ssh',
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 22,
      url,
    };
  }

  const scp = url.match(SCP_LIKE);
  if (scp) {
    return {
      scheme: 'ssh',
      host: scp[2],
      port: 22,
      url,
    };
  }

  throw new Error(
    'Unsupported Git URL. Use git@host:org/repo.git, ssh://host/path.git, or https://…'
  );
}

export function gitUrlNeedsSshKey(url: string): boolean {
  return parseGitUrl(url).scheme === 'ssh';
}

export function gitRepoSlug(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const last = trimmed.split(/[/:]/).filter(Boolean).pop() || 'repo';
  const withoutGit = last.replace(/\.git$/i, '');
  const slug = withoutGit
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'repo';
}

export async function buildGitSshCommand(
  keyContent: string,
  port: number
): Promise<{ command: string; cleanup: () => Promise<void> }> {
  const identity = await writeTemporarySshIdentityFile(keyContent);
  try {
    const env = await sshGitEnv(identity.path, { port });
    return { command: env.GIT_SSH_COMMAND ?? '', cleanup: identity.cleanup };
  } catch (error) {
    await identity.cleanup();
    throw error;
  }
}

/** Identity file + ssh env for SSH remotes; plain env (fast-fail ssh options) otherwise. */
async function prepareGitEnv(
  parsed: ParsedGitUrl,
  keyContent?: string | null
): Promise<{ env: NodeJS.ProcessEnv; cleanup?: () => Promise<void> }> {
  if (parsed.scheme !== 'ssh' || !keyContent?.trim()) {
    return { env: await sshGitEnv() };
  }
  const identity = await writeTemporarySshIdentityFile(keyContent);
  try {
    const env = await sshGitEnv(identity.path, { port: parsed.port });
    return { env, cleanup: identity.cleanup };
  } catch (error) {
    await identity.cleanup();
    throw error;
  }
}

function gitMissingError(error: unknown): Error {
  const err = error as NodeJS.ErrnoException;
  if (err?.code === 'ENOENT') {
    return new Error(
      'git is not installed on this host. Install git, or use the official Docker image.'
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

function gitCommandLabel(args: string[]): string {
  if (args[0] === '--git-dir') {
    if (args[2] === 'remote' && args[3]) return `git remote ${args[3]}`;
    return `git ${args[2] || 'show-ref'}`;
  }
  return `git ${args[0]}`;
}

/** Timeout used for each kind of git call; keeps the wiring testable without module mocks. */
export function gitCallTimeout(kind: 'ls-remote' | 'clone' | 'fetch'): number {
  return kind === 'ls-remote' ? GIT_LS_REMOTE_TIMEOUT_MS : GIT_CLONE_TIMEOUT_MS;
}

function isGitTimeoutError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as { gitTimedOut?: boolean }).gitTimedOut === true
  );
}

/** execFile kills the child on timeout but only reports a signal — explain it. */
export function describeGitRunError(
  error: unknown,
  args: string[],
  timeoutMs: number
): Error {
  const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
  if (err?.code === 'ENOENT') {
    return gitMissingError(error);
  }
  const timedOut =
    err?.killed === true || err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM';
  if (timedOut) {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    return Object.assign(
      new Error(`${gitCommandLabel(args)} timed out after ${seconds}s — host unreachable?`),
      { gitTimedOut: true }
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

const gitRunError = describeGitRunError;

async function runGit(
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? GIT_DEFAULT_TIMEOUT_MS;
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      env: withoutRepoGitEnv(options.env ?? process.env),
      cwd: options.cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { stdout: stdout || '', stderr: stderr || '' };
  } catch (error) {
    throw gitRunError(error, args, timeoutMs);
  }
}

export async function testGitRepo(options: {
  url: string;
  keyContent?: string | null;
}): Promise<{ refCount: number; stdout: string }> {
  const parsed = parseGitUrl(options.url);
  if (parsed.scheme === 'ssh' && !options.keyContent?.trim()) {
    throw new Error('This Git URL needs an SSH key from Settings → SSH keys');
  }

  const { env, cleanup } = await prepareGitEnv(parsed, options.keyContent);
  try {
    const result = await runGit(['ls-remote', '--heads', parsed.url], {
      env,
      timeoutMs: gitCallTimeout('ls-remote'),
    });
    const refCount = result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean).length;
    return { refCount, stdout: result.stdout };
  } finally {
    await cleanup?.();
  }
}

export type GitMirrorPackResult = {
  localPath: string;
  archiveName: string;
  tmpDir: string;
  refCount: number;
  /** Hash + self-test computed on the streamed tar bytes (single pass). */
  inspection: ArtifactInspection;
  /** True when an existing persistent mirror was reused (incremental fetch). */
  mirrorReused?: boolean;
  /** One-line run-log summary (incremental fetch vs fresh clone + reason). */
  mirrorLog?: string;
};

/** Repack incremental fetch packs once the mirror has more than this many. */
export const GIT_MIRROR_REPACK_PACK_THRESHOLD = 16;
const MIRROR_INCOMPLETE_MARKER = '.incomplete';
/** Present while a mirror is being updated; left behind by a crash or cancel. */
const MIRROR_UPDATING_MARKER = '.updating';

/**
 * Stable cache key input: canonicalize scheme/host casing and drop fragments
 * and trailing slashes. The cache is keyed by the remote URL (hashed) rather
 * than the git_repos row id: two backups of the same repository share one
 * mirror, and renaming a repo never invalidates its cache. The API removes the
 * key directory on delete or URL change.
 */
export function normalizeGitMirrorUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^(https?|ssh):\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      url.hash = '';
      url.pathname = url.pathname.replace(/\/+$/, '') || '/';
      return url.toString();
    } catch {
      // Fall back to the raw string below.
    }
  }
  return trimmed.replace(/\/+$/, '');
}

export function gitMirrorCacheKey(url: string): string {
  return createHash('sha256').update(normalizeGitMirrorUrl(url), 'utf8').digest('hex');
}

/** `<instanceDataDir>/cache/git-mirrors`, or `GIT_MIRROR_CACHE_DIR`; null disables caching. */
export function gitMirrorCacheRootFromEnv(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const raw = env.GIT_MIRROR_CACHE_DIR?.trim();
  if (raw) return expandLocalPath(raw);
  const dataDir = instanceDataDir();
  return dataDir ? path.join(dataDir, 'cache', 'git-mirrors') : null;
}

function resolveMirrorCacheRoot(override: string | null | undefined): string | null {
  if (override !== undefined) {
    return override === null ? null : expandLocalPath(override);
  }
  return gitMirrorCacheRootFromEnv();
}

type GlobalWithGitMirrorLocks = typeof globalThis & {
  __lazybackupGitMirrorLocks?: Map<string, Promise<void>>;
};

function gitMirrorLocks(): Map<string, Promise<void>> {
  const g = globalThis as GlobalWithGitMirrorLocks;
  g.__lazybackupGitMirrorLocks ??= new Map();
  return g.__lazybackupGitMirrorLocks;
}

/**
 * Serialize fetch + show-ref + tar (and cache removal) per repository key so
 * two backups of the same repo never touch the same mirror at once.
 */
export async function withGitMirrorLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const locks = gitMirrorLocks();
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => current);
  locks.set(key, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}

/**
 * Drop the cached mirror for a Git URL (API repo delete / URL change).
 * Best-effort callers decide how to report errors.
 */
export async function removeGitMirrorCache(
  url: string,
  options: { mirrorCacheDir?: string | null } = {}
): Promise<boolean> {
  const root = resolveMirrorCacheRoot(options.mirrorCacheDir);
  if (!root) return false;
  const key = gitMirrorCacheKey(url);
  await withGitMirrorLock(key, async () => {
    await fs.rm(path.join(root, key), { recursive: true, force: true });
  });
  return true;
}

async function countRefs(
  mirrorDir: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<number> {
  let refs: { stdout: string };
  try {
    refs = await runGit(['--git-dir', mirrorDir, 'show-ref'], { env, signal });
  } catch (error) {
    // show-ref exits 1 without output when there is nothing to show.
    const err = error as { code?: unknown; stdout?: unknown };
    if (err?.code === 1 && !String(err.stdout ?? '').trim()) throw new GitRemoteEmptyError();
    throw error;
  }
  return refs.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean).length;
}

/** The remote answered but has no branches or tags: nothing to back up. */
export class GitRemoteEmptyError extends Error {
  constructor() {
    super(
      'The Git remote has no refs (no branches or tags), so there is nothing to back up. ' +
        'Push a first commit, or check that the repository was not emptied or recreated. Earlier backups were not touched.'
    );
    this.name = 'GitRemoteEmptyError';
  }
}

/**
 * Point the mirror's HEAD at the remote's current default branch: a fetch
 * updates every branch but not HEAD, and a clone of a restored mirror whose
 * HEAD names a deleted branch checks out nothing. Best effort.
 */
async function syncMirrorHead(
  mirrorDir: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<string> {
  try {
    const remote = await runGit(
      ['--git-dir', mirrorDir, 'ls-remote', '--symref', 'origin', 'HEAD'],
      { env, timeoutMs: gitCallTimeout('ls-remote'), signal }
    );
    const target = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(remote.stdout)?.[1];
    if (!target) return '';
    const current = await runGit(['--git-dir', mirrorDir, 'symbolic-ref', '-q', 'HEAD'], { env })
      .then((result) => result.stdout.trim())
      .catch(() => '');
    if (current === target) return '';
    // Fails when the branch appeared after the fetch: the next run handles it.
    await runGit(['--git-dir', mirrorDir, 'show-ref', '--verify', '--quiet', target], { env });
    await runGit(['--git-dir', mirrorDir, 'symbolic-ref', 'HEAD', target], { env });
    return `Default branch is now ${target.slice('refs/heads/'.length)}`;
  } catch (error) {
    if (signal?.aborted) throw error;
    return '';
  }
}

type MirrorEntryKind = 'missing' | 'file' | 'dir' | 'other';

async function entryKind(target: string): Promise<MirrorEntryKind> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) return 'other';
    if (stat.isDirectory()) return 'dir';
    if (stat.isFile()) return 'file';
    return 'other';
  } catch {
    return 'missing';
  }
}

type MirrorState = 'ok' | 'missing' | 'dirty' | 'url-changed' | 'invalid';

const MIRROR_STATE_REASON: Record<Exclude<MirrorState, 'ok'>, string> = {
  missing: 'first run',
  dirty: 'previous run interrupted',
  'url-changed': 'URL changed',
  invalid: 'mirror invalid',
};

async function inspectMirror(
  mirrorDir: string,
  url: string,
  markerPath: string
): Promise<MirrorState> {
  if ((await entryKind(markerPath)) !== 'missing') return 'dirty';
  if ((await entryKind(mirrorDir)) === 'missing') return 'missing';
  if ((await entryKind(mirrorDir)) !== 'dir') return 'invalid';
  if ((await entryKind(path.join(mirrorDir, 'HEAD'))) !== 'file') return 'invalid';
  if ((await entryKind(path.join(mirrorDir, 'objects'))) !== 'dir') return 'invalid';
  try {
    const storedUrl = await runGit([
      '--git-dir',
      mirrorDir,
      'config',
      '--get',
      'remote.origin.url',
    ]);
    if (storedUrl.stdout.trim() !== url) return 'url-changed';
    const bare = await runGit([
      '--git-dir',
      mirrorDir,
      'rev-parse',
      '--is-bare-repository',
    ]);
    return bare.stdout.trim() === 'true' ? 'ok' : 'invalid';
  } catch {
    return 'invalid';
  }
}

async function cleanupMirrorTempDirs(keyDir: string): Promise<void> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(keyDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.startsWith('mirror.git.tmp-'))
      .map((name) =>
        fs.rm(path.join(keyDir, name), { recursive: true, force: true }).catch(() => {})
      )
  );
}

/**
 * Clone into a sibling temp directory and rename it into place atomically.
 * The marker stays around while work is in flight so a crash/cancel that
 * leaves a partial mirror is detected and re-cloned by the next run.
 */
async function clonePersistentMirror(options: {
  keyDir: string;
  mirrorDir: string;
  markerPath: string;
  url: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<void> {
  const { keyDir, mirrorDir, markerPath, url, env, signal } = options;
  await fs.mkdir(keyDir, { recursive: true });
  await cleanupMirrorTempDirs(keyDir);
  await fs.writeFile(markerPath, 'incomplete\n');
  const tmpMirror = path.join(
    keyDir,
    `mirror.git.tmp-${randomBytes(6).toString('hex')}`
  );
  try {
    // Clone first: a failed clone (network/auth down) must not throw away a
    // previous mirror, whose stable packs are the dedup baseline.
    await runGit(['clone', '--mirror', '--quiet', url, tmpMirror], {
      env,
      timeoutMs: gitCallTimeout('clone'),
      signal,
    });
    await runGit(['--git-dir', tmpMirror, 'config', 'gc.auto', '0'], { env });
    await fs.rm(mirrorDir, { recursive: true, force: true });
    await fs.rename(tmpMirror, mirrorDir);
    await fs.rm(markerPath, { force: true });
  } catch (error) {
    await fs.rm(tmpMirror, { recursive: true, force: true }).catch(() => {});
    await fs.rm(markerPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function countPacks(mirrorDir: string): Promise<number> {
  try {
    const entries = await fs.readdir(path.join(mirrorDir, 'objects', 'pack'));
    return entries.filter((name) => name.endsWith('.pack')).length;
  } catch {
    return 0;
  }
}

/**
 * `gc.auto=0` keeps regular fetches from rewriting the whole pack set.
 * Geometric repack merges only small packs into a geometric progression and
 * leaves the big pack untouched, so unchanged bytes keep stable chunk hashes.
 */
async function maybeGeometricRepack(
  mirrorDir: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<void> {
  if ((await countPacks(mirrorDir)) <= GIT_MIRROR_REPACK_PACK_THRESHOLD) return;
  signal?.throwIfAborted();
  try {
    await runGit(['--git-dir', mirrorDir, 'repack', '--geometric=2', '-d', '--quiet'], {
      env,
      timeoutMs: gitCallTimeout('fetch'),
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    // Best effort: an older git without --geometric must not fail the backup.
  }
}

/**
 * A clone checks everything the remote sent, so it counts as a full check. The
 * connectivity walk covers remotes on this host, which git copies unchecked.
 */
async function finishFreshClone(options: {
  mirrorDir: string;
  keyDir: string;
  env: NodeJS.ProcessEnv;
  git: GitRunner;
  signal?: AbortSignal;
}): Promise<number> {
  const refCount = await countRefs(options.mirrorDir, options.env, options.signal);
  await assertFreshMirrorConnected(options.git);
  await recordFullMirrorCheck(options.keyDir);
  return refCount;
}

async function assertFreshMirrorConnected(git: GitRunner): Promise<string | null> {
  try {
    return await assertMirrorConnected(git);
  } catch (error) {
    if (!(error instanceof MirrorDamagedError)) throw error;
    throw new Error(
      `The Git remote itself is damaged: a fresh clone is missing objects (${error.message}). Run "git fsck --full" on the remote repository; nothing was backed up and earlier backups were not touched.`
    );
  }
}

async function syncPersistentMirror(options: {
  mirrorDir: string;
  keyDir: string;
  markerPath: string;
  url: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}): Promise<{ refCount: number; mirrorReused: boolean; mirrorLog: string }> {
  const { mirrorDir, keyDir, markerPath, url, env, signal } = options;
  await fs.mkdir(keyDir, { recursive: true });
  await cleanupMirrorTempDirs(keyDir);
  const git: GitRunner = (args) =>
    runGit(['--git-dir', mirrorDir, ...args], {
      env,
      timeoutMs: gitCallTimeout('fetch'),
      signal,
    });
  const updatingPath = path.join(keyDir, MIRROR_UPDATING_MARKER);

  const state = await inspectMirror(mirrorDir, url, markerPath);
  if (state !== 'ok') {
    await clonePersistentMirror({ keyDir, mirrorDir, markerPath, url, env, signal });
    await fs.rm(updatingPath, { force: true });
    const refCount = await finishFreshClone({ mirrorDir, keyDir, env, git, signal });
    return {
      refCount,
      mirrorReused: false,
      mirrorLog: `Git mirror: fresh clone (${MIRROR_STATE_REASON[state]})`,
    };
  }

  // Fetch and repack are crash-safe in git (objects first, refs/old packs
  // updated last), so an interrupted fetch leaves a usable mirror. The marker
  // only asks the next run for a full check instead of waiting for the weekly one.
  let updateError: unknown;
  try {
    const interrupted = (await entryKind(updatingPath)) !== 'missing';
    await fs.writeFile(updatingPath, 'updating\n');
    await runGit(['--git-dir', mirrorDir, 'config', 'gc.auto', '0'], { env });
    await runGit(['--git-dir', mirrorDir, 'remote', 'update', '--prune'], {
      env,
      timeoutMs: gitCallTimeout('fetch'),
      signal,
    });
    const refCount = await countRefs(mirrorDir, env, signal);
    const headLog = await syncMirrorHead(mirrorDir, env, signal);
    await maybeGeometricRepack(mirrorDir, env, signal);
    const lines = ['Git mirror: incremental fetch (cache hit)', headLog];
    // Old objects are never read by a fetch: without these checks a damaged
    // mirror would be backed up as a success until retention removed every
    // good version.
    lines.push((await assertMirrorConnected(git)) ?? '');
    if (interrupted || (await fullMirrorCheckDue(keyDir))) {
      const incomplete = await fullMirrorCheck(git);
      // Recorded even when it ran out of time: a repository too big for it
      // must not spend that time on every run.
      await recordFullMirrorCheck(keyDir);
      lines.push(incomplete ?? 'Git mirror: full integrity check ok');
    } else {
      await assertPackChecksums(mirrorDir, { signal });
    }
    await fs.rm(updatingPath, { force: true });
    return { refCount, mirrorReused: true, mirrorLog: lines.filter(Boolean).join('\n') };
  } catch (error) {
    updateError = error;
    if (signal?.aborted || isGitTimeoutError(error) || error instanceof GitRemoteEmptyError) {
      throw error;
    }
  }

  // Corrupt mirror or failed fetch: try one clean clone. If the remote itself
  // is unreachable/auth fails, keep both errors readable (fetch error first).
  const damaged = updateError instanceof MirrorDamagedError;
  const updateMessage = updateError instanceof Error ? updateError.message : String(updateError);
  try {
    await clonePersistentMirror({ keyDir, mirrorDir, markerPath, url, env, signal });
  } catch (cloneError) {
    if (signal?.aborted) throw cloneError;
    const cloneMessage = cloneError instanceof Error ? cloneError.message : String(cloneError);
    throw new Error(
      damaged
        ? `The cached Git mirror is damaged (${updateMessage}) and a fresh clone failed: ${cloneMessage}. Nothing was backed up; the next run tries again.`
        : `Git mirror update failed: ${updateMessage}; fresh clone also failed: ${cloneMessage}`
    );
  }
  await fs.rm(updatingPath, { force: true });
  const refCount = await finishFreshClone({ mirrorDir, keyDir, env, git, signal });
  return {
    refCount,
    mirrorReused: false,
    mirrorLog: damaged
      ? `Git mirror: fresh clone (the cached mirror was damaged: ${updateMessage})`
      : 'Git mirror: fresh clone (incremental fetch failed)',
  };
}

export type UpdatedGitMirror = {
  /** Bare mirror directory (`…/mirror.git`); stable only while the callback runs. */
  mirrorDir: string;
  /** Persistent cache key (`sha256(normalized url)`), or null without a cache. */
  cacheKey: string | null;
  refCount: number;
  mirrorReused: boolean;
  mirrorLog: string;
};

export type GitMirrorSourceOptions = {
  url: string;
  keyContent?: string | null;
  /** Abort the clone/fetch (and whatever the callback does with the signal). */
  signal?: AbortSignal;
  /** Override the cache root (tests): undefined = env/data dir, null = no cache. */
  mirrorCacheDir?: string | null;
  /** Test seam for local-path remotes; defaults to parseGitUrl. */
  parseUrl?: (url: string) => ParsedGitUrl;
};

/**
 * Update the mirror for `url` (persistent cache: incremental fetch; no cache:
 * fresh clone into a temp dir) and run `fn` on it **while still holding the
 * per-URL mirror lock**, so no other backup can fetch/repack/remove the shared
 * mirror while `fn` reads it. Without a cache the clone lives in `scratchDir`
 * when given (the caller removes it), otherwise in a temp dir removed after
 * `fn` settles.
 */
export async function withUpdatedGitMirror<T>(
  options: GitMirrorSourceOptions & { scratchDir?: string },
  fn: (mirror: UpdatedGitMirror) => Promise<T>
): Promise<T> {
  const parsed = (options.parseUrl ?? parseGitUrl)(options.url);
  if (parsed.scheme === 'ssh' && !options.keyContent?.trim()) {
    throw new Error('This Git URL needs an SSH key from Settings → SSH keys');
  }
  const { env, cleanup } = await prepareGitEnv(parsed, options.keyContent);
  try {
    options.signal?.throwIfAborted();
    const cacheRoot = resolveMirrorCacheRoot(options.mirrorCacheDir);

    if (!cacheRoot) {
      const ownScratch = options.scratchDir
        ? null
        : await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-git-'));
      const scratch = options.scratchDir ?? ownScratch!;
      try {
        const mirrorDir = path.join(scratch, 'mirror.git');
        await runGit(['clone', '--mirror', '--quiet', parsed.url, mirrorDir], {
          env,
          timeoutMs: gitCallTimeout('clone'),
          signal: options.signal,
        });
        const refCount = await countRefs(mirrorDir, env, options.signal);
        const git: GitRunner = (args) =>
          runGit(['--git-dir', mirrorDir, ...args], {
            env,
            timeoutMs: gitCallTimeout('fetch'),
            signal: options.signal,
          });
        await assertFreshMirrorConnected(git);
        const missing = await describeMissingContent(git);
        options.signal?.throwIfAborted();
        return await fn({
          mirrorDir,
          cacheKey: null,
          refCount,
          mirrorReused: false,
          mirrorLog: ['Git mirror: fresh clone (no persistent cache)', ...missing].join('\n'),
        });
      } finally {
        if (ownScratch) await fs.rm(ownScratch, { recursive: true, force: true }).catch(() => {});
      }
    }

    const key = gitMirrorCacheKey(parsed.url);
    const keyDir = path.join(cacheRoot, key);
    const mirrorDir = path.join(keyDir, 'mirror.git');
    const markerPath = path.join(keyDir, MIRROR_INCOMPLETE_MARKER);
    return await withGitMirrorLock(key, async () => {
      const synced = await syncPersistentMirror({
        mirrorDir,
        keyDir,
        markerPath,
        url: parsed.url,
        env,
        signal: options.signal,
      });
      const missing = await describeMissingContent((args) =>
        runGit(['--git-dir', mirrorDir, ...args], { env, signal: options.signal })
      );
      options.signal?.throwIfAborted();
      return fn({
        mirrorDir,
        cacheKey: key,
        ...synced,
        mirrorLog: [synced.mirrorLog, ...missing].join('\n'),
      });
    });
  } finally {
    await cleanup?.();
  }
}

/** Archive file name used for Git mirror backups (`<base>.tar.gz`). */
export function gitMirrorArchiveName(archiveBaseName: string): string {
  return `${archiveBaseName.replace(/\.tar\.gz$/i, '')}.tar.gz`;
}

export async function packGitMirror(
  options: GitMirrorSourceOptions & { archiveBaseName: string }
): Promise<GitMirrorPackResult> {
  // Validate before creating the temp dir (same error as before).
  const parsed = (options.parseUrl ?? parseGitUrl)(options.url);
  if (parsed.scheme === 'ssh' && !options.keyContent?.trim()) {
    throw new Error('This Git URL needs an SSH key from Settings → SSH keys');
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-git-'));
  const archiveName = gitMirrorArchiveName(options.archiveBaseName);
  const localPath = path.join(tmpDir, archiveName);

  try {
    const synced = await withUpdatedGitMirror(
      { ...options, scratchDir: tmpDir },
      async (mirror) => {
        const inspection = await packGitMirrorTar({
          mirrorDir: mirror.mirrorDir,
          outputPath: localPath,
          archiveName,
          signal: options.signal,
        });
        return { ...mirror, inspection };
      }
    );
    return {
      localPath,
      archiveName,
      tmpDir,
      refCount: synced.refCount,
      inspection: synced.inspection,
      mirrorReused: synced.mirrorReused,
      mirrorLog: synced.mirrorLog,
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw error instanceof Error ? error : new Error(String(error));
  }
}
