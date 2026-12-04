import type { Database } from 'bun:sqlite';
import fs from 'fs/promises';
import path from 'path';
import type { BroConfig } from '../config';
import { saveConfig } from '../config';
import { errorMessage, OwnError } from './errors';
import {
  clearVersionCatalog,
  deleteFolderRow,
  deleteVersionRow,
  failInterruptedVersions,
  folderSchedule,
  getFolder,
  getFolderBySource,
  getVersion,
  insertFolder,
  insertVersion,
  listFolders,
  listVersions,
  updateFolder,
  updateVersion,
  versionSummaries,
  type FolderRow,
  type VersionRow,
} from './catalog';
import { createHostStore, type FetchLike } from './host-store';
import { JobQueue, type OwnJob } from './jobs';
import { runBackup } from './backup';
import { runRestore, checkRestoreTarget } from './restore';
import { checkSourceFolder } from './paths';
import { DEFAULT_KEEP_VERSIONS, DEFAULT_SCHEDULE, nextDueAt, parseKeep, parseSchedule, type Schedule } from './schedule';
import { folderPrefix, newFolderId, parseObjectKey, versionStartedAt } from './layout';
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
  const log = options.log ?? ((message: string) => console.log(`[lazybro] ${message}`));
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  const jobs = new JobQueue(now);
  let authRejectedToken: string | null = null;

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
  };

  let timer: ReturnType<typeof setInterval> | null = null;

  /** Connected, and the host has not rejected our token since it was issued. */
  function connected(): boolean {
    const cfg = getCfg();
    if (!isConnected(cfg)) return false;
    if (authRejectedToken !== null && authRejectedToken === cfg.outboundToken) return false;
    if (options.isRevoked?.()) return false;
    return true;
  }

  function keyDeps(): KeyDeps {
    return { cfg: getCfg(), saveCfg, now: now() };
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

  /** Why a backup cannot start right now, or null when it can. */
  function backupBlock(): OwnError | null {
    const cfg = getCfg();
    if (!connected()) {
      return new OwnError('not_connected', "Connect to your friend's LazyBackup first. Backups resume once you're connected.");
    }
    if (!cfg.keyBackupConfirmedAt) {
      return new OwnError('key_backup_required', 'Save a copy of your LazyBro key before the first backup.');
    }
    if (!readPrimaryIdentity(cfg.dataDir)) {
      return new OwnError('key_missing', 'Your LazyBro key is missing. Import the key file or the key text you saved.');
    }
    return null;
  }

  function enqueueBackup(folderId: string): OwnJob {
    const existing = jobs.active('backup', folderId);
    if (existing) return existing;
    return jobs.enqueue({
      kind: 'backup',
      folderId,
      run: (ctx) => runBackup(rt, folderId, ctx),
    });
  }

  /** Create the key on first use, but never when backups already exist. */
  async function ensureFreshIdentity(): Promise<void> {
    const cfg = getCfg();
    const existing = readPrimaryIdentity(cfg.dataDir);
    if (existing) {
      const recipient = await recipientFor(existing);
      if (cfg.ageRecipient !== recipient) {
        cfg.ageRecipient = recipient;
        saveCfg(cfg);
      }
      return;
    }
    if (hasLocalVersions(db)) return;
    const secret = await generateSecretKey();
    writeIdentityFile(cfg.dataDir, secret);
    cfg.ageRecipient = await recipientFor(secret);
    cfg.keyBackupConfirmedAt = null;
    saveCfg(cfg);
  }

  /** Prototype folderBackupPath becomes one own folder (daily 03:00, keep 3). */
  async function migrateLegacyFolder(): Promise<void> {
    const cfg = getCfg();
    const legacy = cfg.folderBackupPath;
    if (!legacy) return;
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
    } catch (error) {
      log(`old folder backup was not migrated: ${errorMessage(error)}`);
    }
    cfg.folderBackupPath = null;
    saveCfg(cfg);
  }

  /** Scheduler: enqueue each due folder once, then move its next run forward. */
  function tick(): void {
    if (!connected()) return;
    const at = now();
    for (const row of listFolders(db)) {
      if (row.enabled !== 1 || !row.next_due_at) continue;
      if (Date.parse(row.next_due_at) > at.getTime()) continue;
      if (backupBlock()) continue;
      enqueueBackup(row.id);
      updateFolder(db, row.id, { next_due_at: nextDueAt(folderSchedule(row), at).toISOString() });
    }
  }

  async function start(): Promise<void> {
    failInterruptedVersions(db, now().toISOString());
    await fs.rm(rt.spoolDir, { recursive: true, force: true }).catch(() => {});
    await migrateLegacyFolder();
    await ensureFreshIdentity().catch((error) => log(`key setup: ${errorMessage(error)}`));
    tick();
    timer = setInterval(tick, tickMs);
  }

  function stop(): void {
    if (timer) clearInterval(timer);
    timer = null;
  }

  async function state(): Promise<OwnState> {
    await ensureFreshIdentity().catch(() => {});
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
    return folderViewById(id);
  }

  async function deleteFolder(id: string, options: { deleteRemote: boolean }): Promise<{ removed: true }> {
    requireFolder(id);
    if (jobs.busyWith(id, null)) {
      throw new OwnError('busy', 'A backup or restore for this folder is running. Wait for it to finish.');
    }
    if (options.deleteRemote) {
      requireConnected(getCfg());
      await store.removeFolder(id);
    }
    deleteFolderRow(db, id);
    return { removed: true };
  }

  function startBackup(folderId: string): { job: OwnJob; created: boolean } {
    requireFolder(folderId);
    const existing = jobs.active('backup', folderId);
    if (existing) return { job: existing, created: false };
    const block = backupBlock();
    if (block) throw block;
    return { job: enqueueBackup(folderId), created: true };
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

  /** Make the local catalog match what the host holds for this folder. */
  async function reconcile(folderId: string): Promise<void> {
    requireConnected(getCfg());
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
    for (const row of listVersions(db, folderId)) {
      if (row.status === 'running') continue;
      if (!byVersion.has(row.id)) deleteVersionRow(db, row.id);
    }
    for (const [versionId, info] of byVersion) {
      const row = getVersion(db, versionId);
      if (row && row.status !== 'running') {
        const status = info.manifest ? (row.status === 'deleting' ? 'deleting' : 'complete') : 'failed';
        updateVersion(db, versionId, {
          status,
          error: info.manifest ? row.error : "Upload didn't finish. The next backup will remove it.",
        });
      } else if (!row) {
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
    requireConnected(getCfg());
    if (readDecryptIdentities(getCfg().dataDir).length === 0) {
      throw new OwnError('key_missing', 'Your LazyBro key is missing. Import the key file or the key text you saved.');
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

  function clearCatalog(): void {
    clearVersionCatalog(db);
  }

  async function currentSecret(): Promise<string> {
    await ensureFreshIdentity().catch(() => {});
    const secret = readPrimaryIdentity(getCfg().dataDir);
    if (!secret) {
      throw new OwnError('key_missing', 'Your LazyBro key is missing. Import the key file or the key text you saved.');
    }
    return secret;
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
      throw new OwnError('key_missing', 'Your LazyBro key is missing. Import the key file or the key text you saved.');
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
  }): Promise<{ unchanged: boolean; recipient: string; confirmedAt: string }> {
    const replace = input.replace === true;
    if (input.content !== undefined) {
      return importKeyFile(keyDeps(), { content: input.content, passphrase: input.passphrase, replace });
    }
    if (input.secretKey !== undefined) {
      return importSecretKey(keyDeps(), { secretKey: input.secretKey, replace });
    }
    throw new OwnError('invalid', 'Choose a key file, or paste your key text.');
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
