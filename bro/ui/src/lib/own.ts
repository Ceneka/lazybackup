// "My backups": the client for the agent's /api/own/* routes. The agent backs
// up the user's own folders to the friend's LazyBackup host, encrypted with a
// key only this computer holds. Types mirror the agent contract; every call
// goes through the one API helper (token + CSRF headers).

import { api } from './api';
import { formatBytes } from './format';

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
  startedAt: string | null;
  finishedAt: string | null;
};

export type OwnHost = {
  name: string;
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

/** Error code the agent sends when a backup is asked before the key is saved. */
export const KEY_BACKUP_REQUIRED = 'key_backup_required';

const enc = encodeURIComponent;

export const ownApi = {
  state: () => api<OwnState>('/api/own/state'),

  createFolder: (input: FolderInput) => api<OwnFolder>('/api/own/folders', { method: 'POST', body: input }),

  updateFolder: (id: string, patch: FolderPatch) =>
    api<OwnFolder>(`/api/own/folders/${enc(id)}`, { method: 'PATCH', body: patch }),

  deleteFolder: (id: string, deleteRemote: boolean) =>
    api<unknown>(`/api/own/folders/${enc(id)}`, { method: 'DELETE', body: { deleteRemote } }),

  startBackup: (folderId: string) =>
    api<{ jobId: string }>(`/api/own/folders/${enc(folderId)}/backup`, { method: 'POST', body: {} }),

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
    api<unknown>('/api/own/key/import', { method: 'POST', body: input }),
};

export function isTerminal(job: Pick<OwnJob, 'state'>): boolean {
  return job.state === 'done' || job.state === 'failed';
}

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

/** The wizard is done once the key has been confirmed (the agent refuses backups before that). */
export function keyNeedsSetup(key: Pick<OwnKey, 'confirmedAt'> | null | undefined): boolean {
  return !key?.confirmedAt;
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
