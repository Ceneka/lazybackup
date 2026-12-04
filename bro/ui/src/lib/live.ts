import { createContext, useContext } from 'react';
import { api } from './api';
import type { DesktopUpdate } from './desktop';
import type { BroStatus } from './types';

export const POLL_IDLE_MS = 5000;
export const POLL_BUSY_MS = 1000;
/** How often the desktop app asks its updater (the browser gets the agent's answer on every poll). */
export const DESKTOP_UPDATE_CHECK_MS = 60 * 60 * 1000;

export type UpdateView = {
  available: boolean;
  /** Version on offer, when known. */
  latest: string | null;
  /** True inside the desktop app: installs in place. Otherwise a download link. */
  inApp: boolean;
  downloadUrl: string | null;
  /** Whether any update source answered, so About can say "up to date". */
  checked: boolean;
};

export function updateView(status: BroStatus | null, desktop: DesktopUpdate | null, inApp: boolean): UpdateView {
  const server = status?.update ?? null;
  const available = desktop?.available === true || server?.available === true;
  return {
    available,
    latest: available ? (desktop?.version || server?.latest || null) : null,
    inApp,
    downloadUrl: server?.downloadUrl ?? null,
    checked: desktop !== null || server !== null,
  };
}

export type LiveState = {
  status: BroStatus | null;
  /** Re-reads /api/status now (after a save, a pairing, a retry). */
  refresh: () => Promise<void>;
  /** Result of the desktop updater, or null outside the desktop app. */
  desktopUpdate: DesktopUpdate | null;
  refreshDesktopUpdate: () => Promise<void>;
  inDesktopApp: boolean;
};

export const LiveContext = createContext<LiveState | null>(null);

export function useLive(): LiveState {
  const value = useContext(LiveContext);
  if (!value) throw new Error('useLive must be used inside LiveContext');
  return value;
}

export function isBusy(status: BroStatus | null): boolean {
  const kind = status?.sync?.activity?.kind;
  return Boolean(kind) && kind !== 'idle';
}

/**
 * Polls /api/status: every second while the agent is busy, every five seconds
 * otherwise. Also re-reads on window focus and when the page becomes visible.
 * Stops entirely while `active` is false (after Quit).
 */
export function createStatusPoller(
  active: boolean,
  onStatus: (status: BroStatus) => void
): { refresh: () => Promise<void>; stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  let latest: BroStatus | null = null;

  const schedule = () => {
    clearTimeout(timer);
    if (!alive) return;
    timer = setTimeout(() => void refresh(), isBusy(latest) ? POLL_BUSY_MS : POLL_IDLE_MS);
  };

  async function refresh(): Promise<void> {
    if (!alive) return;
    try {
      const status = await api<BroStatus>('/api/status');
      latest = status;
      if (alive) onStatus(status);
    } catch {
      /* keep the last view; the next poll retries */
    } finally {
      schedule();
    }
  }

  const onFocus = () => void refresh();
  const onVisible = () => {
    if (!document.hidden) void refresh();
  };
  if (active) {
    void refresh();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
  }

  return {
    refresh,
    stop: () => {
      alive = false;
      clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    },
  };
}
