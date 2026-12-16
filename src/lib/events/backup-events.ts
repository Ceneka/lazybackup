import { EventEmitter } from 'events';

export type BackupEventStatus = 'running' | 'success' | 'failed';

export type BackupEvent = {
  type: 'backup.started' | 'backup.finished';
  historyId: string;
  configId: string;
  backupName: string;
  status: BackupEventStatus;
  errorMessage?: string;
  mailboxPending?: boolean;
  at: string;
};

export type RestoreEventStatus = 'running' | 'success' | 'failed' | 'waiting';

export type RestoreEvent = {
  type: 'restore.started' | 'restore.finished';
  restoreId: string;
  historyId: string;
  configId: string;
  status: RestoreEventStatus;
  errorMessage?: string;
  recallId?: string;
  at: string;
};

export type RunKind = 'backup' | 'restore';

export type RunProgressEvent = {
  type: 'run.progress';
  kind: RunKind;
  id: string;
  configId: string;
  phase?: string;
  /** New log text since the previous progress event (≤16 KiB; tail + marker if truncated). */
  logAppend?: string;
  at: string;
};

export type LazyBackupEvent = BackupEvent | RestoreEvent | RunProgressEvent;

const EVENT_NAME = 'backup';

type GlobalWithBus = typeof globalThis & {
  __lazybackupBackupEvents?: EventEmitter;
};

function getBus(): EventEmitter {
  const g = globalThis as GlobalWithBus;
  if (!g.__lazybackupBackupEvents) {
    const bus = new EventEmitter();
    bus.setMaxListeners(100);
    g.__lazybackupBackupEvents = bus;
  }
  return g.__lazybackupBackupEvents;
}

export function emitBackupEvent(event: LazyBackupEvent): void {
  // Isolate subscribers: one broken SSE listener must never stop delivery to
  // the others or make the run's own bookkeeping throw.
  for (const listener of getBus().listeners(EVENT_NAME)) {
    try {
      (listener as (event: LazyBackupEvent) => void)(event);
    } catch (error) {
      console.error('Backup event listener failed:', error);
    }
  }
}

export function emitRestoreEvent(event: RestoreEvent): void {
  emitBackupEvent(event);
}

export function subscribeBackupEvents(
  cb: (event: LazyBackupEvent) => void
): () => void {
  const bus = getBus();
  bus.on(EVENT_NAME, cb);
  return () => {
    bus.off(EVENT_NAME, cb);
  };
}
