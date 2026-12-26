/**
 * Spawn a shell pipeline in its own process group and stop all of it on abort.
 *
 * `spawn(…, { signal })` signals only `/bin/sh`: the `gzip`/`psql`/`docker exec`
 * it started keep running, so a "cancelled" restore used to run to the end.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import type { StreamSpawn } from '@/lib/ssh/stream-command';

/** Time between SIGTERM and SIGKILL for a group that ignores the first one. */
export const GROUP_KILL_GRACE_MS = 1500;

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Stop the whole group led by `child` (SIGTERM, then SIGKILL for leftovers). */
export function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (!signalGroup(pid, 'SIGTERM')) {
    child.kill('SIGTERM');
    return;
  }
  const startedAt = Date.now();
  const timer = setInterval(() => {
    // An empty group ends the watch, so a reused id is never signalled later.
    if (!signalGroup(pid, 0)) {
      clearInterval(timer);
    } else if (Date.now() - startedAt >= GROUP_KILL_GRACE_MS) {
      clearInterval(timer);
      signalGroup(pid, 'SIGKILL');
    }
  }, 100);
  timer.unref?.();
}

/**
 * `child_process.spawn` with `detached` and group-wide abort. Unlike the
 * built-in `signal` option the child reports its real exit, so callers only
 * continue once the pipeline is gone. Callers check `signal.aborted` themselves.
 */
export function spawnGroup(
  command: string,
  args: readonly string[],
  options: SpawnOptions & { signal?: AbortSignal }
): ChildProcess {
  const { signal, ...rest } = options;
  signal?.throwIfAborted();
  const child = spawn(command, [...args], { ...rest, detached: true });
  if (signal) {
    const onAbort = () => killProcessGroup(child);
    signal.addEventListener('abort', onAbort, { once: true });
    const release = () => signal.removeEventListener('abort', onAbort);
    child.once('exit', release);
    child.once('error', release);
  }
  return child;
}

/** {@link spawnGroup} for the stream helpers; `kill()` reaches the whole group. */
export const spawnGroupForStream: StreamSpawn = (command, args, options) => {
  const child = spawnGroup(command, args, options);
  child.kill = () => {
    killProcessGroup(child);
    return true;
  };
  return child as unknown as ReturnType<StreamSpawn>;
};
