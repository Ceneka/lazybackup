// "My backups": the client for the agent's /api/own/* routes. The agent backs
// up the user's own folders to the friend's LazyBackup host, encrypted with a
// key only this computer holds. Types mirror the agent contract; every call
// goes through the one API helper (token + CSRF headers).

import { api } from './api';
import { formatBytes, plural } from './format';

export type Schedule = { kind: 'daily'; time: string } | { kind: 'every'; hours: number };

export type OwnVersionsSummary = {
  count: number;
  latestAt: string | null;
  bytes: number;
};

export type OwnFolder = {
  id: string;
  label: string;
  path: string;
  keep: number;
  schedule: Schedule;
  enabled: boolean;
  nextDueAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  /** Stable reason of `lastError`, e.g. `source_empty`. */
  lastErrorCode: string | null;
  /** Something the last finished backup left out. */
  lastWarning: string | null;
  versions: OwnVersionsSummary;
};

export type JobKind = 'backup' | 'restore';
export type JobState = 'queued' | 'running' | 'done' | 'failed';

export type OwnJob = {
  jobId: string;
  kind: JobKind;
  folderId: string | null;
  versionId: string | null;
  state: JobState;
  phase: string | null;
  bytesDone: number;
  bytesTotal: number;
  error: string | null;
  /** Non-fatal notes from the job: skipped files, links not restored. Capped by the agent. */
  warnings: string[];
  startedAt: string | null;
  finishedAt: string | null;
};

export type OwnHost = {
  name: string | null;
  usedBytes: number;
  quotaBytes: number;
  storeLimitBytes: number;
  acceptBackups: boolean;
};

export type OwnKey = {
  exists: boolean;
  recipient: string | null;
  confirmedAt: string | null;
};

export type OwnState = {
  connected: boolean;
  host: OwnHost;
  key: OwnKey;
  folders: OwnFolder[];
  jobs: OwnJob[];
};

export type OwnVersionStatus = 'running' | 'complete' | 'failed' | 'deleting';

export type OwnVersion = {
  id: string;
  status: OwnVersionStatus;
  startedAt: string | null;
  finishedAt: string | null;
  /** Null for a version found on the host that this install never packed (only the stored size is known). */
  plainBytes: number | null;
  cipherBytes: number | null;
  parts: number;
};

export type FolderInput = {
  path: string;
  label?: string;
  keep?: number;
  schedule?: Schedule;
};

export type FolderPatch = Partial<{
  label: string;
  keep: number;
  schedule: Schedule;
  enabled: boolean;
}>;

export type KeyExport = { filename: string; content: string };

/** What a recovery found on the host: folders and versions this key can open. */
export type RecoverResult = { folders: number; versions: number; skipped: number };

/** Result of an import. `recovered` is null when the host could not be asked. */
export type KeyImportResult = {
  ok: true;
  unchanged: boolean;
  recipient: string;
  confirmedAt: string;
  recovered: RecoverResult | null;
};

/**
 * Which host copies a folder removal keeps or deletes. `none` is for a folder with
 * no versions on the host; the agent refuses a folder with versions unless one of the others.
 */
export type RemoteCopies = 'delete' | 'keep' | 'none';

/** Warnings shown in full before the rest is folded into "and N more". */
export const WARNINGS_SHOWN = 20;

/** Error code the agent sends when a backup is asked before the key is saved. */
export const KEY_BACKUP_REQUIRED = 'key_backup_required';

const enc = encodeURIComponent;

export const ownApi = {
  state: () => api<OwnState>('/api/own/state'),

  createFolder: (input: FolderInput) => api<OwnFolder>('/api/own/folders', { method: 'POST', body: input }),

  updateFolder: (id: string, patch: FolderPatch) =>
    api<OwnFolder>(`/api/own/folders/${enc(id)}`, { method: 'PATCH', body: patch }),

  deleteFolder: (id: string, remote: RemoteCopies) =>
    api<{ removed: true; remoteRemoved: boolean; remoteKept: boolean }>(`/api/own/folders/${enc(id)}`, {
      method: 'DELETE',
      body: remoteBody(remote),
    }),

  /** `acceptEmpty` stores the folder even though it has no files now and earlier versions do. */
  startBackup: (folderId: string, acceptEmpty = false) =>
    api<{ jobId: string }>(`/api/own/folders/${enc(folderId)}/backup`, {
      method: 'POST',
      body: acceptEmpty ? { acceptEmpty: true } : {},
    }),

  /** `refresh` asks the agent to re-read the host's list before answering. */
  versions: (folderId: string, refresh = true) =>
    api<OwnVersion[]>(`/api/own/folders/${enc(folderId)}/versions${refresh ? '?refresh=1' : ''}`),

  deleteVersion: (versionId: string) => api<unknown>(`/api/own/versions/${enc(versionId)}`, { method: 'DELETE' }),

  restoreVersion: (versionId: string, targetDir: string) =>
    api<{ jobId: string }>(`/api/own/versions/${enc(versionId)}/restore`, {
      method: 'POST',
      body: { targetDir },
    }),

  job: (jobId: string) => api<OwnJob>(`/api/own/jobs/${enc(jobId)}`),

  exportKey: (passphrase: string) =>
    api<KeyExport>('/api/own/key/export', { method: 'POST', body: { passphrase } }),

  revealKey: () => api<{ secretKey: string }>('/api/own/key/reveal', { method: 'POST', body: { confirm: true } }),

  /** Proof 1: the saved key file and the passphrase it was locked with. */
  verifyKeyFile: (content: string, passphrase: string) =>
    api<{ confirmedAt: string }>('/api/own/key/verify-file', { method: 'POST', body: { content, passphrase } }),

  /** Proof 2: the whole key, pasted back from the password manager. */
  verifyKeySecret: (secretKey: string) =>
    api<{ confirmedAt: string }>('/api/own/key/verify-secret', { method: 'POST', body: { secretKey } }),

  importKey: (input: { content: string; passphrase: string; replace?: boolean } | { secretKey: string; replace?: boolean }) =>
    api<KeyImportResult>('/api/own/key/import', { method: 'POST', body: input }),

  /** Look on the host for folders and backups this key can open (after a reinstall). */
  recover: () => api<RecoverResult>('/api/own/recover', { method: 'POST', body: {} }),
};

/** The body the agent's DELETE route reads for each choice. */
export function remoteBody(remote: RemoteCopies): { deleteRemote: boolean; keepRemote?: boolean } {
  if (remote === 'delete') return { deleteRemote: true };
  if (remote === 'keep') return { deleteRemote: false, keepRemote: true };
  return { deleteRemote: false };
}

export function isTerminal(job: Pick<OwnJob, 'state'>): boolean {
  return job.state === 'done' || job.state === 'failed';
}

/** The remove dialog's copy when the agent refuses because the folder is busy. */
export const BUSY_FOLDER_MESSAGE = 'A backup of this folder is running. Try again when it finishes.';

export function isActiveJob(job: Pick<OwnJob, 'state'>): boolean {
  return job.state === 'queued' || job.state === 'running';
}

/** 0–100 while the job reports byte totals, otherwise null (indeterminate). */
export function jobPercent(job: Pick<OwnJob, 'bytesDone' | 'bytesTotal'>): number | null {
  const total = Number(job.bytesTotal) || 0;
  if (total <= 0) return null;
  const done = Math.min(total, Math.max(0, Number(job.bytesDone) || 0));
  return Math.round((done / total) * 100);
}

/** Whether the background worker has anything to show right now. */
export function hasActiveJobs(state: Pick<OwnState, 'jobs'> | null): boolean {
  return Boolean(state?.jobs?.some((job) => isActiveJob(job)));
}

/** Folder name shown on cards: the label, else the last segment of the path. */
export function folderTitle(folder: Pick<OwnFolder, 'label' | 'path'>): string {
  const label = (folder.label || '').trim();
  if (label) return label;
  const parts = folder.path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || folder.path;
}

/**
 * No key saved yet. The agent creates the key the first time the wizard or Settings
 * asks for it, so `exists` alone does not mean the person has saved it: the wizard is
 * done once the key has been confirmed (the agent refuses backups before that).
 */
export function keyNeedsSetup(key: Pick<OwnKey, 'confirmedAt'> | null | undefined): boolean {
  return !key?.confirmedAt;
}

/**
 * A folder the recovery brought back: disabled and never scheduled. A folder the person
 * paused keeps its next run time, so the two are told apart by that.
 */
export function isRecoveredPaused(folder: Pick<OwnFolder, 'enabled' | 'nextDueAt'>): boolean {
  return !folder.enabled && folder.nextDueAt === null;
}

/** "Found 2 folders and 5 backups on Sam." (or nothing found); null when there is no result to show. */
export function recoverySummary(result: RecoverResult | null | undefined, host: string): string | null {
  if (!result) return null;
  const folders = Math.max(0, result.folders);
  const versions = Math.max(0, result.versions);
  const skippedNote =
    result.skipped > 0 ? ` ${result.skipped} could not be read with this key and were left out.` : '';
  if (folders === 0 && versions === 0) return `No backups for this key were found on ${host}.${skippedNote}`;
  return `Found ${folders} ${plural(folders, 'folder', 'folders')} and ${versions} ${plural(versions, 'backup', 'backups')} on ${host}.${skippedNote}`;
}

/** "1 warning" / "3 warnings". */
export function warningsLabel(count: number): string {
  return `${count} ${plural(count, 'warning', 'warnings')}`;
}

/** Local-time HH:MM, the way schedules are written. */
export function clockTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * "Will retry at 03:15" after a failed run: nextDueAt is the retry time then. A retry
 * on another day names the day. Null when there is no failure or no time.
 */
export function retryText(
  folder: Pick<OwnFolder, 'lastError' | 'nextDueAt' | 'enabled'>,
  now: Date = new Date()
): string | null {
  if (!folder.enabled || !folder.lastError || !folder.nextDueAt) return null;
  const due = new Date(folder.nextDueAt);
  if (!Number.isFinite(due.getTime())) return null;
  const sameDay =
    due.getFullYear() === now.getFullYear() && due.getMonth() === now.getMonth() && due.getDate() === now.getDate();
  if (sameDay) return `Will retry at ${clockTime(due)}`;
  const day = due.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `Will retry ${day} at ${clockTime(due)}`;
}

/** The newest finished backup job of a folder among the given jobs, or null. */
export function latestFinishedBackup(
  jobs: Array<OwnJob | null | undefined>,
  folderId: string
): OwnJob | null {
  let best: OwnJob | null = null;
  for (const job of jobs) {
    if (!job || job.kind !== 'backup' || job.folderId !== folderId || !isTerminal(job)) continue;
    if (!best || (job.finishedAt ?? '') > (best.finishedAt ?? '')) best = job;
  }
  return best;
}

/** The space this person's backups use on the host, against the limit they can use. */
export function hostUsage(host: OwnHost): { used: number; limit: number; percent: number } {
  const used = Math.max(0, Number(host.usedBytes) || 0);
  const limit = Math.max(0, Number(host.storeLimitBytes) || 0) || Math.max(0, Number(host.quotaBytes) || 0);
  const percent = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return { used, limit, percent };
}

/**
 * Size text for a version row. The agent knows the plain size only for versions
 * it packed itself; a version found on the host has just its stored size, so say so
 * instead of showing "0 B".
 */
export function versionSizeLabel(version: Pick<OwnVersion, 'plainBytes' | 'cipherBytes'>): string {
  if (version.plainBytes != null) return formatBytes(version.plainBytes);
  if (version.cipherBytes != null) return `${formatBytes(version.cipherBytes)} stored`;
  return 'Size unknown';
}
