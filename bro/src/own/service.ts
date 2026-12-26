import type { Database } from 'bun:sqlite';
import fs from 'fs/promises';
import path from 'path';
import type { BroConfig, OwnKeptFolder } from '../config';
import { saveConfig } from '../config';
import { singleLine } from '../log';
import { errorMessage, OwnError } from './errors';
import {
  deleteFolderRow,
  failInterruptedVersions,
  folderSchedule,
  getFolder,
  getFolderBySource,
  getVersion,
  insertFolder,
  insertPart,
  insertVersion,
  listFolders,
  listVersions,
  clearVersionCatalog,
  deleteVersionRow,
  updateFolder,
  updateVersion,
  versionSummaries,
  type FolderRow,
  type VersionRow,
} from './catalog';
import { createHostStore, type FetchLike } from './host-store';
import { JobQueue, type OwnJob } from './jobs';
import { runBackup } from './backup';
import { checkRestoreTarget, fetchManifest, runRestore } from './restore';
import { checkSourceFolder, normalizeAbsolutePath } from './paths';
import { DEFAULT_KEEP_VERSIONS, DEFAULT_SCHEDULE, nextDueAt, parseKeep, parseSchedule, type Schedule } from './schedule';
import { folderPrefix, newFolderId, parseObjectKey, versionStartedAt } from './layout';
import type { Manifest } from './manifest';
import {
  exportKeyFile,
  importKeyFile,
  importSecretKey,
  type KeyDeps,
  verifyKeyFile,
  verifySecretKey,
} from './keys';
import {
  generateSecretKey,
  readDecryptIdentities,
  readPrimaryIdentity,
  recipientFor,
  writeIdentityFile,
} from './identity';
import {
  hasLocalVersions,
  isConnected,
  protectedPaths,
  removeVersion,
  requireConnected,
  type OwnRuntime,
} from './runtime';

export const DEFAULT_PART_BYTES = 512 * 1024 * 1024;
const MIN_PART_BYTES = 1024;
const DEFAULT_TICK_MS = 60_000;

/** Retry delays after a failed scheduled backup: 15 min, then 1 h, then 4 h. Never past the normal slot. */
export const RETRY_BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000] as const;

export function retryDelayMs(failures: number): number {
  const index = Math.min(Math.max(failures, 1), RETRY_BACKOFF_MS.length) - 1;
  return RETRY_BACKOFF_MS[index]!;
}

export type OwnServiceOptions = {
  db: Database;
  getCfg: () => BroConfig;
  saveCfg?: (cfg: BroConfig) => void;
  /** Host transport. Defaults to the SSRF-guarded remote fetch. */
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
  now?: () => Date;
  partBytes?: number;
  tickMs?: number;
  /** True when the sync loop has seen the host revoke this connection. */
  isRevoked?: () => boolean;
  log?: (message: string) => void;
};

export type FolderView = {
  id: string;
  label: string;
  path: string;
  keep: number;
  schedule: { kind: 'daily'; time: string } | { kind: 'every'; hours: number };
  enabled: boolean;
  nextDueAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  /** Why the last run failed, e.g. `source_empty`; null when it did not or the reason has no code. */
  lastErrorCode: string | null;
  /** Something the last finished run left out. */
  lastWarning: string | null;
  versions: { count: number; latestAt: string | null; bytes: number };
};

export type VersionView = {
  id: string;
  folderId: string;
  status: VersionRow['status'];
  startedAt: string;
  finishedAt: string | null;
  plainBytes: number | null;
  cipherBytes: number | null;
  parts: number;
  error: string | null;
};

export type RecoverResult = { folders: number; versions: number; skipped: number };

export type OwnState = {
  connected: boolean;
  host: {
    name: string | null;
    usedBytes: number;
    quotaBytes: number;
    storeLimitBytes: number | null;
    acceptBackups: boolean | null;
  };
  key: { exists: boolean; recipient: string | null; confirmedAt: string | null };
  folders: FolderView[];
  jobs: OwnJob[];
};

export function defaultPartBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.LAZYBRO_PART_BYTES);
  if (!Number.isSafeInteger(raw) || raw < MIN_PART_BYTES) return DEFAULT_PART_BYTES;
  return Math.min(raw, DEFAULT_PART_BYTES);
}

function scheduleView(schedule: Schedule): FolderView['schedule'] {
  return schedule.kind === 'daily'
    ? { kind: 'daily', time: schedule.time }
    : { kind: 'every', hours: schedule.hours };
}

function folderView(row: FolderRow, summary: { count: number; latestAt: string | null; bytes: number } | undefined): FolderView {
  return {
    id: row.id,
    label: row.label,
    path: row.source_path,
    keep: row.keep_versions,
    schedule: scheduleView(folderSchedule(row)),
    enabled: row.enabled === 1,
    nextDueAt: row.next_due_at,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    lastErrorCode: row.last_error_code ?? null,
    lastWarning: row.last_warning ?? null,
    versions: summary ?? { count: 0, latestAt: null, bytes: 0 },
  };
}

function versionView(row: VersionRow): VersionView {
  return {
    id: row.id,
    folderId: row.folder_id,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    plainBytes: row.plain_bytes,
    cipherBytes: row.cipher_bytes,
    parts: row.part_count,
    error: row.error,
  };
}

const NOT_CONNECTED_MESSAGE = "Connect to your friend's LazyBackup first. Backups resume once you're connected.";
const KEY_MISSING_MESSAGE =
  'Your LazyBro key is missing. Import the key file or the key text you saved.';
const REMOVING_MESSAGE = 'LazyBro is removing your backups. Try again in a moment.';

export type OwnService = ReturnType<typeof createOwnService>;

/**
 * Own backups: folders, scheduled and manual backups, versions and restores.
 * Everything here talks to the local catalog and the friend's LazyBackup host.
 * The HTTP layer (api.ts) only parses input and maps errors.
 */
export function createOwnService(options: OwnServiceOptions) {
  const { db, getCfg } = options;
  const now = options.now ?? (() => new Date());
  const saveCfg = options.saveCfg ?? saveConfig;
  const log = options.log ?? ((message: string) => console.log(`[lazybro] ${singleLine(message, 1000)}`));
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const jobs = new JobQueue(now);
  let authRejectedToken: string | null = null;
  /** Consecutive failed scheduled runs per folder (in memory: a restart starts the backoff again). */
  const failureStreak = new Map<string, number>();
  /** Folders being removed: no new job may start for them. */
  const deletingFolders = new Set<string>();
  /** True while deleteMyBackups runs, and after it succeeds until the next pairing. */
  let paused = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let recovering: Promise<RecoverResult> | null = null;

  const store = createHostStore({
    getCfg,
    fetch: options.fetch,
    sleep: options.sleep,
    retryDelaysMs: options.retryDelaysMs,
    onAuthRejected: (token) => {
      authRejectedToken = token;
    },
  });

  const rt: OwnRuntime = {
    db,
    getCfg,
    saveCfg,
    store,
    spoolDir: path.join(getCfg().dataDir, 'own-spool'),
    partBytes: options.partBytes ?? defaultPartBytes(),
    now,
    versionInUse: (versionId) => jobs.busyWith(null, versionId),
  };

  /** Connected, and the host has not rejected our token since it was issued. */
  function connected(): boolean {
    const cfg = getCfg();
    if (!isConnected(cfg)) return false;
    if (authRejectedToken !== null && authRejectedToken === cfg.outboundToken) return false;
    if (options.isRevoked?.()) return false;
    return true;
  }

  function keyDeps(): KeyDeps {
    const cfg = getCfg();
    return {
      cfg,
      saveCfg,
      now: now(),
      inUse: hasLocalVersions(db) || Boolean(cfg.keyBackupConfirmedAt),
    };
  }

  function requireFolder(id: string): FolderRow {
    const row = getFolder(db, id);
    if (!row) throw new OwnError('not_found', 'That folder is not in LazyBro any more.');
    return row;
  }

  function folderViewById(id: string): FolderView {
    const row = requireFolder(id);
    const summary = versionSummaries(db).get(id);
    return folderView(row, summary);
  }

  function assertNotRemoving(): void {
    if (paused) throw new OwnError('busy', REMOVING_MESSAGE);
  }

  /** Why a backup cannot start right now, or null when it can. */
  function backupBlock(): OwnError | null {
    const cfg = getCfg();
    if (paused) return new OwnError('busy', REMOVING_MESSAGE);
    if (!connected()) {
      return new OwnError('not_connected', NOT_CONNECTED_MESSAGE);
    }
    if (!cfg.keyBackupConfirmedAt) {
      return new OwnError('key_backup_required', 'Save a copy of your LazyBro key before the first backup.');
    }
    if (!readPrimaryIdentity(cfg.dataDir)) {
      return new OwnError('key_missing', KEY_MISSING_MESSAGE);
    }
    return null;
  }

  function enqueueBackup(folderId: string, origin: 'scheduled' | 'manual', acceptEmpty = false): OwnJob {
    const existing = jobs.active('backup', folderId);
    if (existing) return existing;
    return jobs.enqueue({
      kind: 'backup',
      folderId,
      run: async (ctx) => {
        try {
          await runBackup(rt, folderId, ctx, { acceptEmpty });
        } catch (error) {
          if (origin === 'scheduled') scheduleRetry(folderId);
          throw error;
        }
        if (failureStreak.delete(folderId)) {
          // Back to normal after a failing streak: the next slot is the normal one.
          const row = getFolder(db, folderId);
          if (row && row.enabled === 1) {
            updateFolder(db, folderId, { next_due_at: nextDueAt(folderSchedule(row), now()).toISOString() });
          }
        }
      },
    });
  }

  /** A failed scheduled run retries after a backoff, never later than its normal slot. */
  function scheduleRetry(folderId: string): void {
    const row = getFolder(db, folderId);
    if (!row || row.enabled !== 1) return;
    const failures = (failureStreak.get(folderId) ?? 0) + 1;
    failureStreak.set(folderId, failures);
    const at = now().getTime();
    const normal = nextDueAt(folderSchedule(row), now()).getTime();
    const retryAt = Math.min(at + retryDelayMs(failures), normal);
    updateFolder(db, folderId, { next_due_at: new Date(retryAt).toISOString() });
  }

  /**
   * The key used for backups and restores. A missing key on a fresh install is
   * made here, when the user asks for it (the key wizard, export). It is never
   * made once backups exist: a new key would strand them.
   */
  async function ensureKey(): Promise<string> {
    const cfg = getCfg();
    const existing = readPrimaryIdentity(cfg.dataDir);
    if (existing) {
      await refreshRecipient();
      return existing;
    }
    if (hasLocalVersions(db)) throw new OwnError('key_missing', KEY_MISSING_MESSAGE);
    const secret = await generateSecretKey();
    writeIdentityFile(cfg.dataDir, secret);
    cfg.ageRecipient = await recipientFor(secret);
    cfg.keyBackupConfirmedAt = null;
    saveCfg(cfg);
    return secret;
  }

  /** Keep the recorded recipient in step with the key file. Never creates a key. */
  async function refreshRecipient(): Promise<void> {
    const cfg = getCfg();
    const secret = readPrimaryIdentity(cfg.dataDir);
    if (!secret) return;
    const recipient = await recipientFor(secret);
    if (cfg.ageRecipient !== recipient) {
      cfg.ageRecipient = recipient;
      saveCfg(cfg);
    }
  }

  /**
   * Prototype folderBackupPath becomes one own folder (daily 03:00, keep 3). The
   * setting is cleared only when the folder is in place or the path can never work.
   * A folder that is only temporarily missing (an unmounted disk) is tried again.
   */
  async function migrateLegacyFolder(): Promise<void> {
    const cfg = getCfg();
    const legacy = cfg.folderBackupPath;
    if (!legacy) return;
    let finished = false;
    try {
      const source = await checkSourceFolder(legacy, protectedPaths(cfg));
      if (!getFolderBySource(db, source.path)) {
        const id = newFolderId();
        insertFolder(db, {
          id,
          label: source.label,
          source_path: source.path,
          keep_versions: DEFAULT_KEEP_VERSIONS,
          schedule: DEFAULT_SCHEDULE,
          enabled: 1,
          next_due_at: nextDueAt(DEFAULT_SCHEDULE, now()).toISOString(),
          last_run_at: null,
          last_error: null,
          created_at: now().toISOString(),
        });
        log(`migrated the old folder backup of ${source.path} into your own backups`);
      }
      finished = true;
    } catch (error) {
      const permanent = legacyFailureIsPermanent(error, legacy);
      log(
        `old folder backup of ${legacy} was not migrated: ${errorMessage(error)}` +
          (permanent ? '' : ' (will try again on the next start)')
      );
      finished = permanent;
    }
    if (finished) {
      cfg.folderBackupPath = null;
      saveCfg(cfg);
    }
  }

  function startTimer(): void {
    stopTimer();
    timer = setInterval(tick, tickMs);
  }

  function stopTimer(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  /** Scheduler: enqueue each due folder once, then move its next run forward. */
  function tick(): void {
    if (!connected() || paused) return;
    const at = now();
    for (const row of listFolders(db)) {
      if (row.enabled !== 1 || !row.next_due_at) continue;
      if (deletingFolders.has(row.id)) continue;
      if (Date.parse(row.next_due_at) > at.getTime()) continue;
      if (backupBlock()) continue;
      enqueueBackup(row.id, 'scheduled');
      updateFolder(db, row.id, { next_due_at: nextDueAt(folderSchedule(row), at).toISOString() });
    }
  }

  async function start(): Promise<void> {
    failInterruptedVersions(db, now().toISOString());
    await fs.rm(rt.spoolDir, { recursive: true, force: true }).catch(() => {});
    await migrateLegacyFolder();
    await refreshRecipient().catch((error) => log(`key setup: ${errorMessage(error)}`));
    tick();
    startTimer();
  }

  function stop(): void {
    stopTimer();
  }

  async function state(): Promise<OwnState> {
    await refreshRecipient().catch(() => {});
    const cfg = getCfg();
    const summaries = versionSummaries(db);
    return {
      connected: connected(),
      host: {
        name: cfg.remoteLabel,
        usedBytes: cfg.hostStoredBytes,
        quotaBytes: cfg.quotaBytes,
        storeLimitBytes: cfg.hostStoreLimitBytes,
        acceptBackups: cfg.hostAcceptBackups,
      },
      key: {
        exists: Boolean(readPrimaryIdentity(cfg.dataDir)),
        recipient: cfg.ageRecipient,
        confirmedAt: cfg.keyBackupConfirmedAt,
      },
      folders: listFolders(db).map((row) => folderView(row, summaries.get(row.id))),
      jobs: jobs.list().slice(0, 20),
    };
  }

  async function addFolder(input: { path: unknown; label?: unknown; keep?: unknown; schedule?: unknown }): Promise<FolderView> {
    const cfg = getCfg();
    const source = await checkSourceFolder(input.path, protectedPaths(cfg));
    if (getFolderBySource(db, source.path)) {
      throw new OwnError('conflict', 'That folder is already in your backups.');
    }
    const keep = input.keep === undefined ? DEFAULT_KEEP_VERSIONS : parseKeep(input.keep);
    const schedule = input.schedule === undefined ? DEFAULT_SCHEDULE : parseSchedule(input.schedule);
    const label =
      typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : source.label;
    const id = newFolderId();
    const at = now();
    insertFolder(db, {
      id,
      label,
      source_path: source.path,
      keep_versions: keep,
      schedule,
      enabled: 1,
      next_due_at: nextDueAt(schedule, at).toISOString(),
      last_run_at: null,
      last_error: null,
      created_at: at.toISOString(),
    });
    return folderViewById(id);
  }

  function updateFolderSettings(
    id: string,
    patch: { label?: unknown; keep?: unknown; schedule?: unknown; enabled?: unknown }
  ): FolderView {
    const row = requireFolder(id);
    if (deletingFolders.has(id)) throw new OwnError('busy', 'This folder is being removed.');
    const update: Parameters<typeof updateFolder>[2] = {};
    if (patch.label !== undefined) {
      if (typeof patch.label !== 'string' || !patch.label.trim()) {
        throw new OwnError('invalid', 'Give the folder a name.');
      }
      update.label = patch.label.trim().slice(0, 80);
    }
    if (patch.keep !== undefined) update.keep_versions = parseKeep(patch.keep);
    let schedule: Schedule | undefined;
    if (patch.schedule !== undefined) {
      schedule = parseSchedule(patch.schedule);
      update.schedule = schedule;
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new OwnError('invalid', 'enabled must be true or false');
      update.enabled = patch.enabled ? 1 : 0;
      if (patch.enabled && row.enabled !== 1) {
        update.next_due_at = nextDueAt(schedule ?? folderSchedule(row), now()).toISOString();
      }
    }
    if (schedule) {
      update.next_due_at = nextDueAt(schedule, now()).toISOString();
    }
    updateFolder(db, id, update);
    failureStreak.delete(id);
    return folderViewById(id);
  }

  /**
   * Remove an own folder. The host copies must be dealt with explicitly:
   * `deleteRemote` removes them; `keepRemote` leaves them on the host and remembers
   * the folder so recovery can re-adopt it. Without either, a folder that has
   * versions is refused with `remote_copies_remain`.
   */
  async function deleteFolder(
    id: string,
    options: { deleteRemote: boolean; keepRemote?: boolean }
  ): Promise<{ removed: true; remoteRemoved: boolean; remoteKept: boolean }> {
    const row = requireFolder(id);
    if (options.deleteRemote && options.keepRemote) {
      throw new OwnError('invalid', 'Choose either to delete the copies on the host or to keep them, not both.');
    }
    if (deletingFolders.has(id)) throw new OwnError('busy', 'This folder is already being removed.');
    if (jobs.isRunning((job) => job.folderId === id)) {
      throw new OwnError('busy', 'A backup or restore for this folder is running. Wait for it to finish.');
    }
    const hasVersions = listVersions(db, id).length > 0;
    if (!options.deleteRemote && !options.keepRemote && hasVersions) {
      throw new OwnError(
        'remote_copies_remain',
        'This folder still has copies on your friend’s LazyBackup. Delete them too, or keep them there.'
      );
    }
    if (options.deleteRemote) requireConnected(getCfg());

    // Nothing below awaits before the mark, so no job can start for this folder in between.
    deletingFolders.add(id);
    jobs.cancelQueued((job) => job.folderId === id);
    updateFolder(db, id, { enabled: 0 });
    try {
      if (options.deleteRemote) await store.removeFolder(id);
    } catch (error) {
      deletingFolders.delete(id);
      updateFolder(db, id, { enabled: row.enabled });
      throw error;
    }
    if (!options.deleteRemote && options.keepRemote && hasVersions) {
      const cfg = getCfg();
      const kept: OwnKeptFolder = { id, label: row.label, sourcePath: row.source_path, keptAt: now().toISOString() };
      cfg.ownKeptFolders = [...(cfg.ownKeptFolders ?? []).filter((entry) => entry.id !== id), kept].slice(-200);
      saveCfg(cfg);
    }
    deleteFolderRow(db, id);
    deletingFolders.delete(id);
    failureStreak.delete(id);
    return { removed: true, remoteRemoved: options.deleteRemote, remoteKept: !options.deleteRemote && hasVersions };
  }

  /** `acceptEmpty`: the owner says the folder is empty on purpose. Scheduled runs never do. */
  function startBackup(folderId: string, options: { acceptEmpty?: boolean } = {}): { job: OwnJob; created: boolean } {
    requireFolder(folderId);
    if (deletingFolders.has(folderId)) throw new OwnError('busy', 'This folder is being removed.');
    const existing = jobs.active('backup', folderId);
    if (existing) return { job: existing, created: false };
    const block = backupBlock();
    if (block) throw block;
    return { job: enqueueBackup(folderId, 'manual', options.acceptEmpty === true), created: true };
  }

  /**
   * The versions this install knows about. With `refresh`, the host's list is
   * checked first; when the host cannot be reached the local list is still shown,
   * so an offline friend never blanks the screen.
   */
  async function listFolderVersions(folderId: string, options: { refresh: boolean }): Promise<VersionView[]> {
    requireFolder(folderId);
    if (options.refresh) {
      try {
        await reconcile(folderId);
      } catch (error) {
        log(`versions not refreshed from the host: ${errorMessage(error)}`);
      }
    }
    return listVersions(db, folderId).map(versionView);
  }

  /**
   * Make the local catalog match what the host holds for this folder. Rows that
   * changed while the listing was in flight (a backup finished, a version was
   * deleted) are left alone; a deleted row is never brought back.
   */
  async function reconcile(folderId: string): Promise<void> {
    requireConnected(getCfg());
    const before = new Map(listVersions(db, folderId).map((row) => [row.id, row.status] as const));
    const objects = await store.listAll(folderPrefix(folderId), { retry: false });
    const byVersion = new Map<string, { manifest: boolean; parts: number; bytes: number }>();
    for (const object of objects) {
      const parsed = parseObjectKey(object.key);
      if (!parsed || parsed.folderId !== folderId) continue;
      const entry = byVersion.get(parsed.versionId) ?? { manifest: false, parts: 0, bytes: 0 };
      if (parsed.kind === 'manifest') entry.manifest = true;
      else entry.parts += 1;
      entry.bytes += object.size;
      byVersion.set(parsed.versionId, entry);
    }
    for (const [versionId, status] of before) {
      if (byVersion.has(versionId)) continue;
      const row = getVersion(db, versionId);
      if (!row || row.status !== status || status === 'running') continue;
      deleteVersionRow(db, versionId);
    }
    for (const [versionId, info] of byVersion) {
      const row = getVersion(db, versionId);
      if (row) {
        if (before.get(versionId) !== row.status || row.status === 'running') continue;
        const status = info.manifest ? (row.status === 'deleting' ? 'deleting' : 'complete') : 'failed';
        updateVersion(db, versionId, {
          status,
          error: info.manifest ? row.error : "Upload didn't finish. The next backup will remove it.",
        });
      } else if (!before.has(versionId)) {
        insertVersion(db, {
          id: versionId,
          folder_id: folderId,
          status: info.manifest ? 'complete' : 'failed',
          started_at: versionStartedAt(versionId) ?? now().toISOString(),
          finished_at: null,
          plain_bytes: null,
          cipher_bytes: info.bytes,
          part_count: info.parts,
          tar_sha256: null,
          error: info.manifest ? null : "Upload didn't finish. The next backup will remove it.",
        });
      }
    }
  }

  async function deleteVersion(versionId: string): Promise<{ removed: true }> {
    const row = getVersion(db, versionId);
    if (!row) throw new OwnError('not_found', 'That backup version was not found.');
    if (jobs.busyWith(null, versionId)) {
      throw new OwnError('busy', 'This version is being used by a backup or restore. Wait for it to finish.');
    }
    requireConnected(getCfg());
    await removeVersion(rt, row.folder_id, versionId);
    return { removed: true };
  }

  async function startRestore(versionId: string, targetDir: unknown): Promise<{ job: OwnJob }> {
    const row = getVersion(db, versionId);
    if (!row) throw new OwnError('not_found', 'That backup version was not found.');
    if (row.status !== 'complete') throw new OwnError('conflict', 'Only complete backups can be restored.');
    if (jobs.busyWith(null, versionId)) {
      throw new OwnError('busy', 'This version is already being restored.');
    }
    assertNotRemoving();
    requireConnected(getCfg());
    if (readDecryptIdentities(getCfg().dataDir).length === 0) {
      throw new OwnError('key_missing', KEY_MISSING_MESSAGE);
    }
    const target = await checkRestoreTarget(targetDir, protectedPaths(getCfg()));
    const job = jobs.enqueue({
      kind: 'restore',
      folderId: row.folder_id,
      versionId,
      run: (ctx) => runRestore(rt, versionId, target, ctx),
    });
    return { job };
  }

  function getJob(jobId: string): OwnJob | null {
    return jobs.get(jobId);
  }

  /** Remove every object this install stored on the host (used by disconnect). */
  async function deleteAllRemote(): Promise<number> {
    if (!isConnected(getCfg())) return 0;
    const objects = await store.listAll('v1/');
    const keys = objects.map((object) => object.key);
    const manifests = keys.filter((key) => parseObjectKey(key)?.kind === 'manifest');
    const others = keys.filter((key) => parseObjectKey(key)?.kind !== 'manifest');
    return (await store.removeKeys(manifests)) + (await store.removeKeys(others));
  }

  /**
   * Disconnect with "delete my backups": stop the scheduler, cancel queued work,
   * wait for a running job, then remove everything on the host. Stays paused after
   * success (until the next pairing), so nothing starts between this and the disconnect.
   * On failure the scheduler resumes and the user stays connected.
   */
  async function deleteMyBackups(): Promise<number> {
    paused = true;
    stopTimer();
    jobs.cancelQueued(() => true);
    await jobs.settleRunning(() => true);
    try {
      const removed = await deleteAllRemote();
      clearVersionCatalog(db);
      const cfg = getCfg();
      if (cfg.ownKeptFolders?.length) {
        cfg.ownKeptFolders = [];
        saveCfg(cfg);
      }
      return removed;
    } catch (error) {
      resume();
      throw error;
    }
  }

  /** Lift the pause that deleteMyBackups left behind (after a new pairing) and restart the scheduler. */
  function resume(): void {
    paused = false;
    startTimer();
  }

  /**
   * Rebuild the catalog from the host after a reinstall: every folder and version
   * whose manifest this key can read. Folders come back disabled (their source
   * path may not exist here). Versions this install already knows are left alone.
   */
  function recoverFromHost(): Promise<RecoverResult> {
    if (recovering) return recovering;
    recovering = doRecover().finally(() => {
      recovering = null;
    });
    return recovering;
  }

  async function doRecover(): Promise<RecoverResult> {
    const cfg = getCfg();
    requireConnected(cfg);
    const identities = readDecryptIdentities(cfg.dataDir);
    if (identities.length === 0) throw new OwnError('key_missing', KEY_MISSING_MESSAGE);

    type Seen = { manifest: boolean; bytes: number; sizes: Map<string, number> };
    const byFolder = new Map<string, Map<string, Seen>>();
    for (const object of await store.listAll('v1/f/')) {
      const parsed = parseObjectKey(object.key);
      if (!parsed) continue;
      const versions = byFolder.get(parsed.folderId) ?? new Map<string, Seen>();
      byFolder.set(parsed.folderId, versions);
      const seen = versions.get(parsed.versionId) ?? { manifest: false, bytes: 0, sizes: new Map<string, number>() };
      versions.set(parsed.versionId, seen);
      if (parsed.kind === 'manifest') seen.manifest = true;
      seen.bytes += object.size;
      seen.sizes.set(object.key, object.size);
    }

    const result: RecoverResult = { folders: 0, versions: 0, skipped: 0 };
    const kept = new Set((cfg.ownKeptFolders ?? []).map((entry) => entry.id));
    let keptChanged = false;

    for (const [folderId, found] of byFolder) {
      const fresh = [...found.entries()]
        .filter(([versionId]) => !getVersion(db, versionId))
        .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0));
      if (fresh.length === 0) continue;

      const manifests = new Map<string, Manifest>();
      for (const [versionId, seen] of fresh) {
        if (!seen.manifest) continue;
        try {
          manifests.set(versionId, await fetchManifest(rt, folderId, versionId, identities));
        } catch (error) {
          result.skipped += 1;
          log(`recovery skipped version ${versionId}: ${errorMessage(error)}`);
        }
      }

      if (!getFolder(db, folderId)) {
        const newest = [...manifests.values()][0];
        if (!newest) continue;
        if (!path.isAbsolute(newest.sourcePath)) {
          result.skipped += manifests.size;
          log(`recovery skipped folder ${folderId}: its source path is not absolute`);
          continue;
        }
        const conflict = getFolderBySource(db, newest.sourcePath);
        if (conflict) {
          if (listVersions(db, conflict.id).length > 0 || jobs.busyWith(conflict.id, null)) {
            result.skipped += manifests.size;
            log(`recovery skipped folder ${folderId}: ${newest.sourcePath} is already in your backups`);
            continue;
          }
          // An empty entry for the same folder (nothing backed up yet) gives way to the recovered one.
          deleteFolderRow(db, conflict.id);
        }
        const at = now().toISOString();
        insertFolder(db, {
          id: folderId,
          label: singleLine(newest.label.trim(), 80) || 'Recovered folder',
          source_path: newest.sourcePath,
          keep_versions: DEFAULT_KEEP_VERSIONS,
          schedule: DEFAULT_SCHEDULE,
          enabled: 0,
          next_due_at: null,
          last_run_at: null,
          last_error: null,
          created_at: at,
        });
        result.folders += 1;
        if (kept.has(folderId)) {
          cfg.ownKeptFolders = (cfg.ownKeptFolders ?? []).filter((entry) => entry.id !== folderId);
          kept.delete(folderId);
          keptChanged = true;
        }
        log(`recovered folder ${singleLine(newest.label, 80)} (disabled until you turn it on)`);
      }

      for (const [versionId, seen] of fresh) {
        if (getVersion(db, versionId)) continue;
        const manifest = manifests.get(versionId);
        if (!manifest && seen.manifest) continue;
        const complete = manifest !== undefined && manifest.parts.every((part) => seen.sizes.has(part.key));
        if (manifest && complete) {
          insertVersion(db, {
            id: versionId,
            folder_id: folderId,
            status: 'complete',
            started_at: manifest.createdAt || versionStartedAt(versionId) || new Date(0).toISOString(),
            finished_at: manifest.createdAt,
            plain_bytes: manifest.plainBytes,
            cipher_bytes: seen.bytes,
            part_count: manifest.parts.length,
            tar_sha256: manifest.tarSha256,
            error: null,
          });
          for (const part of manifest.parts) {
            insertPart(db, {
              version_id: versionId,
              n: part.n,
              key: part.key,
              plain_bytes: part.plainBytes,
              cipher_bytes: part.cipherBytes,
              sha256_cipher: part.sha256,
              uploaded_at: manifest.createdAt,
            });
          }
          result.versions += 1;
        } else {
          insertVersion(db, {
            id: versionId,
            folder_id: folderId,
            status: 'failed',
            started_at: versionStartedAt(versionId) ?? now().toISOString(),
            finished_at: null,
            plain_bytes: null,
            cipher_bytes: seen.bytes,
            part_count: 0,
            tar_sha256: null,
            error: "Upload didn't finish. The next backup will remove it.",
          });
        }
      }
    }

    if (keptChanged) saveCfg(cfg);
    return result;
  }

  function clearCatalog(): void {
    clearVersionCatalog(db);
  }

  async function currentSecret(): Promise<string> {
    return ensureKey();
  }

  async function exportKey(passphrase: unknown): Promise<{ filename: string; content: string }> {
    const secret = await currentSecret();
    return exportKeyFile(getCfg(), passphrase, secret, now());
  }

  async function revealKey(): Promise<string> {
    return currentSecret();
  }

  /** The key on disk, without creating one: a proof must check the key the user already has. */
  function requireStoredKey(): string {
    const secret = readPrimaryIdentity(getCfg().dataDir);
    if (!secret) {
      throw new OwnError('key_missing', KEY_MISSING_MESSAGE);
    }
    return secret;
  }

  /** Proof that the saved key file opens with its passphrase and holds this key. */
  async function verifyKeyFileProof(input: { content: unknown; passphrase: unknown }): Promise<string> {
    return verifyKeyFile(keyDeps(), input, requireStoredKey());
  }

  /** Proof that the user pasted the whole key back from their password manager. */
  async function verifyKeySecretProof(input: { secretKey: unknown }): Promise<string> {
    return verifySecretKey(keyDeps(), input, requireStoredKey());
  }

  async function importKey(input: {
    content?: unknown;
    passphrase?: unknown;
    secretKey?: unknown;
    replace?: unknown;
  }): Promise<{ unchanged: boolean; recipient: string; confirmedAt: string; recovered: RecoverResult | null }> {
    const replace = input.replace === true;
    let result: { unchanged: boolean; recipient: string; confirmedAt: string };
    if (input.content !== undefined) {
      result = await importKeyFile(keyDeps(), { content: input.content, passphrase: input.passphrase, replace });
    } else if (input.secretKey !== undefined) {
      result = await importSecretKey(keyDeps(), { secretKey: input.secretKey, replace });
    } else {
      throw new OwnError('invalid', 'Choose a key file, or paste your key text.');
    }
    // A key that opens backups on the host brings their folders and versions back.
    let recovered: RecoverResult | null = null;
    if (connected()) {
      recovered = await recoverFromHost().catch((error) => {
        log(`recovery after the key import failed: ${errorMessage(error)}`);
        return null;
      });
    }
    return { ...result, recovered };
  }

  function summary(): { folders: number; keyConfirmed: boolean; runningJob: OwnJob | null } {
    return {
      folders: listFolders(db).length,
      keyConfirmed: Boolean(getCfg().keyBackupConfirmedAt),
      runningJob: jobs.running(),
    };
  }

  return {
    start,
    stop,
    tick,
    state,
    connected,
    addFolder,
    updateFolder: updateFolderSettings,
    deleteFolder,
    startBackup,
    listFolderVersions,
    deleteVersion,
    startRestore,
    getJob,
    deleteAllRemote,
    deleteMyBackups,
    resume,
    recoverFromHost,
    clearCatalog,
    exportKey,
    revealKey,
    verifyKeyFile: verifyKeyFileProof,
    verifyKeySecret: verifyKeySecretProof,
    importKey,
    summary,
    drain: () => jobs.drain(),
  };
}

/** A legacy folder path that can never work (relative, the disk root, or LazyBro's own data). */
function legacyFailureIsPermanent(error: unknown, legacy: string): boolean {
  if (!(error instanceof OwnError) || error.code !== 'invalid') return false;
  try {
    normalizeAbsolutePath(legacy, 'a folder');
  } catch {
    return true;
  }
  return /LazyBro's own data/.test(error.message);
}
