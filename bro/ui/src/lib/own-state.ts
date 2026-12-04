// React hook over /api/own/state, plus job tracking for backups and restores the
// page started. `live` keeps it polling (folders' last run, progress); without it
// the hook loads once and reloads only when asked.

import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from './api';
import { hasActiveJobs, isTerminal, ownApi, type OwnJob, type OwnState } from './own';

export const OWN_POLL_IDLE_MS = 15000;
export const OWN_POLL_BUSY_MS = 1000;

export type OwnStateView = {
  state: OwnState | null;
  /** Why the last read failed, or '' when it worked. The last good state is kept. */
  error: string;
  reload: () => Promise<void>;
  /** Watch a job this page started. `onDone` runs once, when it finishes. */
  track: (jobId: string, onDone?: (job: OwnJob) => void) => void;
  /** Latest answer for every tracked job, by id (null until the first answer). */
  jobs: Record<string, OwnJob | null>;
};

export function useOwnState({ live = false }: { live?: boolean } = {}): OwnStateView {
  const [state, setState] = useState<OwnState | null>(null);
  const [error, setError] = useState('');
  const [jobs, setJobs] = useState<Record<string, OwnJob | null>>({});
  const [tick, setTick] = useState(0);
  const callbacks = useRef(new Map<string, (job: OwnJob) => void>());
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const next = await ownApi.state();
      if (alive.current) {
        setState(next);
        setError('');
      }
    } catch (err) {
      if (alive.current) setError(errorMessage(err));
    }
  }, []);

  const track = useCallback((jobId: string, onDone?: (job: OwnJob) => void) => {
    if (onDone) callbacks.current.set(jobId, onDone);
    setJobs((prev) => (jobId in prev ? prev : { ...prev, [jobId]: null }));
  }, []);

  const openIds = Object.keys(jobs).filter((id) => {
    const job = jobs[id];
    return !job || !isTerminal(job);
  });
  const openKey = openIds.join(',');

  useEffect(() => {
    if (!live && openIds.length === 0) return;
    const delay = openIds.length > 0 || hasActiveJobs(state) ? OWN_POLL_BUSY_MS : OWN_POLL_IDLE_MS;
    const timer = window.setTimeout(async () => {
      const finished: OwnJob[] = [];
      await Promise.all(
        openIds.map(async (id) => {
          try {
            const job = await ownApi.job(id);
            if (!alive.current) return;
            setJobs((prev) => ({ ...prev, [id]: job }));
            if (isTerminal(job)) finished.push(job);
          } catch {
            /* keep waiting; the next tick retries */
          }
        })
      );
      for (const job of finished) {
        const done = callbacks.current.get(job.jobId);
        callbacks.current.delete(job.jobId);
        done?.(job);
      }
      if (live || finished.length > 0) await reload();
      if (alive.current) setTick((n) => n + 1);
    }, delay);
    return () => window.clearTimeout(timer);
    // openIds is captured through openKey, which changes with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, state, openKey, tick, reload]);

  // Load once on mount, even when not live.
  useEffect(() => {
    void reload();
  }, [reload]);

  return { state, error, reload, track, jobs };
}
