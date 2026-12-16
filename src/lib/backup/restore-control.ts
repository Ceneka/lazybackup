/**
 * In-process registry of running restores, keyed by restoreId.
 *
 * Mirrors `run-control.ts`: a restore registers an AbortController when its
 * job starts and removes it in `finally`. `POST /api/restores/:id/cancel` (and
 * the MCP `cancel_restore` tool) aborts that controller, which kills child
 * processes and makes the restore fail with "Cancelled by user".
 */

import { BackupCancelledError } from './run-control';

export type RestoreControlHandle = {
  signal: AbortSignal;
  /** True when this call created the entry (only it may finish it). */
  owned: boolean;
  finish: () => void;
};

type RestoreControlEntry = {
  restoreId: string;
  controller: AbortController;
  startedAt: number;
  token: symbol;
};

type GlobalWithRestoreControl = typeof globalThis & {
  __lazybackupRestoreControl?: Map<string, RestoreControlEntry>;
};

const controlGlobal = globalThis as GlobalWithRestoreControl;
const activeRestores: Map<string, RestoreControlEntry> =
  controlGlobal.__lazybackupRestoreControl ??
  (controlGlobal.__lazybackupRestoreControl = new Map<string, RestoreControlEntry>());

function finishEntry(entry: RestoreControlEntry): void {
  if (activeRestores.get(entry.restoreId)?.token === entry.token) {
    activeRestores.delete(entry.restoreId);
  }
}

/** Register a restore job's abort controller (or reuse an existing one). */
export function acquireRestoreControl(restoreId: string): RestoreControlHandle {
  const existing = activeRestores.get(restoreId);
  if (existing) {
    return { signal: existing.controller.signal, owned: false, finish: () => {} };
  }
  const controller = new AbortController();
  const entry: RestoreControlEntry = {
    restoreId,
    controller,
    startedAt: Date.now(),
    token: Symbol(restoreId),
  };
  activeRestores.set(restoreId, entry);
  return {
    signal: controller.signal,
    owned: true,
    finish: () => finishEntry(entry),
  };
}

/** Stop a restore from the operator's request. False when not active here. */
export function cancelRestore(restoreId: string): boolean {
  const entry = activeRestores.get(restoreId);
  if (!entry) return false;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new BackupCancelledError('user'));
  }
  return true;
}

/** True when this restore id is running in this process. */
export function isRestoreActive(restoreId: string): boolean {
  return activeRestores.has(restoreId);
}

/** Active restore count (tests / diagnostics). */
export function activeRestoreCount(): number {
  return activeRestores.size;
}

/** Test helper: drop every registration. */
export function resetRestoreControlForTests(): void {
  activeRestores.clear();
}
