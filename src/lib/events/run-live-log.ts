/**
 * In-process live log store + throttled `run.progress` events for backups and
 * restores.
 *
 * Each run keeps at most 256 KiB of output in memory (tail kept, like the stored
 * log cap). Progress events are throttled to at most one per second per run
 * (leading immediate + trailing timer), and each event carries at most 16 KiB of
 * new log text (the tail plus a truncation marker when more is pending).
 * `flushLiveLog` pushes the final pending chunk immediately before the caller
 * emits `*.finished`; the caller then clears the in-memory buffer.
 */

import { emitBackupEvent, type RunKind } from './backup-events';

export const LIVE_LOG_MAX_CHARS = 256 * 1024;
export const LIVE_PROGRESS_MAX_LOG_CHARS = 16 * 1024;
const DEFAULT_THROTTLE_MS = 1000;

type LiveRunState = {
  kind: RunKind;
  id: string;
  configId: string;
  /** Full live log (capped to LIVE_LOG_MAX_CHARS tail) for GET while running. */
  log: string;
  /** Unemitted log since the last `run.progress`. */
  pending: string;
  phase: string | null;
  lastEmittedPhase: string | null;
  lastEmitAt: number;
  timer: ReturnType<typeof setTimeout> | null;
};

type LiveLogGlobal = typeof globalThis & {
  __lazybackupLiveLog?: Map<string, LiveRunState>;
  __lazybackupLiveLogThrottleMs?: number | null;
};

function store(): Map<string, LiveRunState> {
  const g = globalThis as LiveLogGlobal;
  if (!g.__lazybackupLiveLog) g.__lazybackupLiveLog = new Map();
  return g.__lazybackupLiveLog;
}

function throttleMs(): number {
  const g = globalThis as LiveLogGlobal;
  return g.__lazybackupLiveLogThrottleMs ?? DEFAULT_THROTTLE_MS;
}

/** Tests: use a short throttle interval (null restores the 1 s default). */
export function setLiveLogThrottleMsForTests(ms: number | null): void {
  const g = globalThis as LiveLogGlobal;
  g.__lazybackupLiveLogThrottleMs = ms;
}

export function resetLiveLogForTests(): void {
  for (const state of store().values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  store().clear();
  setLiveLogThrottleMsForTests(null);
}

function keyOf(kind: RunKind, id: string): string {
  return `${kind}:${id}`;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

function capTail(text: string, max: number): string {
  if (text.length <= max) return text;
  let dropped = text.length - max;
  let marker = `…[truncated ${dropped} characters]\n`;
  let keep = Math.max(0, max - marker.length);
  let tail = text.slice(-keep);
  // Do not start the stored tail in the middle of a surrogate pair.
  const first = tail.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
  dropped = text.length - tail.length;
  marker = `…[truncated ${dropped} characters]\n`;
  if (marker.length + tail.length > max) {
    tail = tail.slice(Math.max(0, tail.length - Math.max(0, max - marker.length)));
  }
  return `${marker}${tail}`;
}

function ensureState(
  kind: RunKind,
  id: string,
  configId = ''
): LiveRunState {
  const key = keyOf(kind, id);
  let state = store().get(key);
  if (!state) {
    state = {
      kind,
      id,
      configId,
      log: '',
      pending: '',
      phase: null,
      lastEmittedPhase: null,
      lastEmitAt: 0,
      timer: null,
    };
    store().set(key, state);
  } else if (configId && !state.configId) {
    state.configId = configId;
  }
  return state;
}

/** Register a run before its first log line/progress event. */
export function beginLiveRun(
  kind: RunKind,
  id: string,
  configId: string
): void {
  const state = ensureState(kind, id, configId);
  state.configId = configId;
}

export function appendLiveLog(
  kind: RunKind,
  id: string,
  text: string,
  configId?: string
): void {
  if (!text) return;
  const state = ensureState(kind, id, configId);
  state.log = capTail(state.log + text, LIVE_LOG_MAX_CHARS);
  state.pending = capTail(state.pending + text, LIVE_LOG_MAX_CHARS);
  scheduleEmit(state);
}

export function setLivePhase(
  kind: RunKind,
  id: string,
  phase: string,
  configId?: string
): void {
  const state = ensureState(kind, id, configId);
  if (state.phase === phase) return;
  state.phase = phase;
  scheduleEmit(state);
}

function emitNow(state: LiveRunState): void {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const phaseChanged =
    state.phase !== null && state.phase !== state.lastEmittedPhase;
  const pending = state.pending;
  if (!phaseChanged && !pending) return;

  let logAppend: string | undefined;
  state.pending = '';
  if (pending) {
    if (pending.length <= LIVE_PROGRESS_MAX_LOG_CHARS) {
      logAppend = pending;
    } else {
      const dropped = pending.length - LIVE_PROGRESS_MAX_LOG_CHARS;
      const marker = `…[truncated ${dropped} chars]\n`;
      const budget = Math.max(0, LIVE_PROGRESS_MAX_LOG_CHARS - marker.length);
      logAppend = `${marker}${pending.slice(-budget)}`;
    }
  }
  const phase = phaseChanged ? state.phase ?? undefined : undefined;
  state.lastEmitAt = Date.now();
  if (state.phase !== null) state.lastEmittedPhase = state.phase;

  emitBackupEvent({
    type: 'run.progress',
    kind: state.kind,
    id: state.id,
    configId: state.configId,
    ...(phase !== undefined ? { phase } : {}),
    ...(logAppend !== undefined ? { logAppend } : {}),
    at: new Date().toISOString(),
  });
}

function scheduleEmit(state: LiveRunState): void {
  if (state.timer) return;
  const interval = throttleMs();
  const elapsed = Date.now() - state.lastEmitAt;
  if (elapsed >= interval) {
    emitNow(state);
    return;
  }
  const delay = Math.max(1, interval - elapsed);
  state.timer = setTimeout(() => {
    state.timer = null;
    if (!store().has(keyOf(state.kind, state.id))) return;
    emitNow(state);
  }, delay);
  unrefTimer(state.timer);
}

/** Emit any pending log/phase immediately (before `*.finished`). */
export function flushLiveLog(kind: RunKind, id: string): void {
  const state = store().get(keyOf(kind, id));
  if (!state) return;
  emitNow(state);
}

/** Flush any final progress then drop the in-memory buffer. */
export function finishLiveRun(kind: RunKind, id: string): void {
  flushLiveLog(kind, id);
  clearLiveLog(kind, id);
}

export function clearLiveLog(kind: RunKind, id: string): void {
  const key = keyOf(kind, id);
  const state = store().get(key);
  if (state?.timer) clearTimeout(state.timer);
  store().delete(key);
}

export type LiveLogSnapshot = { log: string; phase: string | null };

/** Current live log/phase for a running run, or null when nothing is buffered. */
export function getLiveLogSnapshot(
  kind: RunKind,
  id: string
): LiveLogSnapshot | null {
  const state = store().get(keyOf(kind, id));
  if (!state) return null;
  return { log: state.log, phase: state.phase };
}
