// Shapes of the local agent API (src/main.ts, src/sync.ts, src/folders.ts, src/autostart.ts).

import type { OwnJob } from './own';

export type ActivityKind = 'idle' | 'checking' | 'verifying' | 'downloading' | 'uploading' | 'deleting';

export type SyncActivity = {
  kind: ActivityKind;
  key?: string;
  bytesDone?: number;
  bytesTotal?: number;
};

export type SyncStatus = {
  lastPingAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  hostReachable: boolean;
  authRevoked: boolean;
  needsAttention: boolean;
  pendingPulls: number;
  pendingRecalls: number;
  usedBytes: number;
  quotaBytes: number;
  consecutiveFailures: number;
  nextAttemptAt: string | null;
  activity: SyncActivity;
};

export type PublicConfig = {
  shareDir: string;
  label: string;
  hostBaseUrl: string | null;
  remoteLabel: string | null;
  quotaBytes: number;
  folderBackupPath: string | null;
  lastFolderBackupAt: string | null;
  autostartPrompted: boolean;
  /** Missing on configs written before the guided setup; those count as done. */
  onboardingDone?: boolean;
  pollIntervalMs: number;
  maxTransferKBps: number;
  port: number;
};

export type AutostartStatus = {
  supported: boolean;
  enabled: boolean;
  path: string | null;
  hint: string;
};

export type StoredObject = {
  key: string;
  size: number;
  mtime: string;
};

/** Optional: served once the agent checks for new releases. */
export type UpdateInfo = {
  current: string;
  latest: string | null;
  available: boolean;
  checkedAt: string | null;
  downloadUrl: string | null;
};

/** Summary of "My backups" for the status payload (optional: older agents omit it). */
export type OwnSummary = {
  folders: number;
  keyConfirmed: boolean;
  runningJob: OwnJob | null;
};

export type BroStatus = {
  version: string;
  logPath: string;
  config: PublicConfig;
  sync: SyncStatus;
  objects: StoredObject[];
  autostart: AutostartStatus;
  desktop: boolean;
  diskFreeBytes: number | null;
  update?: UpdateInfo | null;
  own?: OwnSummary;
};

export type FolderSuggestion = {
  path: string;
  label: string;
  freeBytes: number | null;
  totalBytes: number | null;
  exists: boolean;
  writable: boolean;
  current: boolean;
};
