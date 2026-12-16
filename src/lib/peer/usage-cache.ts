import { dirStats, peerDataDir, type PeerNamespaceStats } from './namespace';

export type PeerUsage = PeerNamespaceStats;

type CachedPeerUsage = PeerUsage & { dir: string; at: number };

type InFlightWalk = {
  dir: string;
  promise: Promise<PeerUsage>;
};

/**
 * Safety net for the incremental counters: an entry older than this is served
 * from cache and refreshed with a full walk in the background on the next read.
 */
export const PEER_USAGE_RECALC_AFTER_MS = 6 * 60 * 60 * 1000;

/**
 * All state lives in one globalThis slot: Next.js may load this module in
 * several bundles (instrumentation, route handlers), and the cache, in-flight
 * walks and epochs must agree across them.
 */
type PeerUsageState = {
  cache: Map<string, CachedPeerUsage>;
  /** Coalesce concurrent walks (cold reads and background refreshes) per namespace. */
  inFlight: Map<string, InFlightWalk>;
  /** Bumped on invalidation/mutation so an older walk never caches a stale count. */
  walkEpoch: Map<string, number>;
  walkCount: number;
};

type GlobalWithPeerUsage = typeof globalThis & {
  __lazybackupPeerUsage?: PeerUsageState;
};

function state(): PeerUsageState {
  const g = globalThis as GlobalWithPeerUsage;
  g.__lazybackupPeerUsage ??= {
    cache: new Map(),
    inFlight: new Map(),
    walkEpoch: new Map(),
    walkCount: 0,
  };
  return g.__lazybackupPeerUsage;
}

function usageCache(): Map<string, CachedPeerUsage> {
  return state().cache;
}

function copyStats(stats: PeerUsage): PeerUsage {
  return { bytes: stats.bytes, files: stats.files, dirs: stats.dirs };
}

function sameUsage(a: PeerUsage, b: PeerUsage): boolean {
  return a.bytes === b.bytes && a.files === b.files && a.dirs === b.dirs;
}

function logDrift(peerId: string, cached: PeerUsage, walked: PeerUsage): void {
  console.warn(
    `[peer-usage] drift for ${peerId}: cached bytes=${cached.bytes} files=${cached.files} dirs=${cached.dirs}, walked bytes=${walked.bytes} files=${walked.files} dirs=${walked.dirs} (delta bytes=${walked.bytes - cached.bytes} files=${walked.files - cached.files} dirs=${walked.dirs - cached.dirs})`
  );
}

function bumpEpoch(peerId: string): number {
  const { walkEpoch } = state();
  const next = (walkEpoch.get(peerId) ?? 0) + 1;
  walkEpoch.set(peerId, next);
  return next;
}

async function walkPeerUsage(
  peerId: string,
  dir: string,
  at: number,
  previous?: PeerUsage
): Promise<PeerUsage> {
  const { walkEpoch } = state();
  const epoch = walkEpoch.get(peerId) ?? 0;
  state().walkCount += 1;
  const stats = await dirStats(dir);
  // Cache only when nothing invalidated or mutated the namespace (or switched
  // storage root) while the walk was in flight.
  if ((walkEpoch.get(peerId) ?? 0) === epoch && peerDataDir(peerId) === dir) {
    const next = copyStats(stats);
    if (previous && !sameUsage(previous, next)) {
      logDrift(peerId, previous, next);
    }
    usageCache().set(peerId, { ...next, dir, at });
  }
  return copyStats(stats);
}

function refreshPeerUsageInBackground(
  peerId: string,
  dir: string,
  previous: PeerUsage,
  now: number
): void {
  const { inFlight } = state();
  const pending = inFlight.get(peerId);
  if (pending && pending.dir === dir) return;
  let promise: Promise<PeerUsage>;
  promise = walkPeerUsage(peerId, dir, now, previous)
    .catch((error) => {
      console.warn(
        `[peer-usage] background refresh failed for ${peerId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return previous;
    })
    .finally(() => {
      if (inFlight.get(peerId)?.promise === promise) inFlight.delete(peerId);
    });
  inFlight.set(peerId, { dir, promise });
}

/**
 * Exact current namespace usage for a peer. Warm cache reads are O(1); a miss
 * (or first operation) walks the namespace once and caches the totals. An
 * entry older than PEER_USAGE_RECALC_AFTER_MS is served from cache while a
 * coalesced full walk refreshes it in the background as a drift safety net.
 */
export async function getPeerUsage(
  peerId: string,
  now: number = Date.now()
): Promise<PeerUsage> {
  const dir = peerDataDir(peerId);
  const cache = usageCache();
  const cached = cache.get(peerId);
  if (cached && cached.dir === dir) {
    if (now - cached.at >= PEER_USAGE_RECALC_AFTER_MS) {
      // Restart the freshness clock now: a walk raced by writes is discarded
      // (epoch changed), and without this every read on a busy peer would
      // start another full walk instead of waiting one more interval.
      cached.at = now;
      refreshPeerUsageInBackground(peerId, dir, copyStats(cached), now);
    }
    return copyStats(cached);
  }
  if (cached) cache.delete(peerId);

  const { inFlight } = state();
  const pending = inFlight.get(peerId);
  if (pending && pending.dir === dir) return copyStats(await pending.promise);

  let promise: Promise<PeerUsage>;
  promise = walkPeerUsage(peerId, dir, now).finally(() => {
    if (inFlight.get(peerId)?.promise === promise) inFlight.delete(peerId);
  });
  inFlight.set(peerId, { dir, promise });
  return copyStats(await promise);
}

/**
 * Adjust the cached totals after a namespace mutation. A cold cache is left
 * untouched (the next read walks); a delta that would go negative drops the
 * entry instead of clamping, so drift self-corrects on the next read. Every
 * mutation bumps the epoch so a concurrent walk never caches a raced count.
 */
export function applyPeerUsageDelta(
  peerId: string,
  delta: Partial<PeerUsage>
): void {
  const cache = usageCache();
  const cached = cache.get(peerId);
  bumpEpoch(peerId);
  if (!cached || cached.dir !== peerDataDir(peerId)) return;
  const next = {
    bytes: cached.bytes + (delta.bytes ?? 0),
    files: cached.files + (delta.files ?? 0),
    dirs: cached.dirs + (delta.dirs ?? 0),
  };
  if (next.bytes < 0 || next.files < 0 || next.dirs < 0) {
    cache.delete(peerId);
    return;
  }
  // `at` stays the last full-walk timestamp: incremental updates do not reset
  // the safety-net freshness clock.
  cache.set(peerId, { ...next, dir: cached.dir, at: cached.at });
}

export function invalidatePeerUsage(peerId: string): void {
  bumpEpoch(peerId);
  usageCache().delete(peerId);
  state().inFlight.delete(peerId);
}

/** Tests-only: wipe the cache and walk counter. */
export function clearPeerUsageCache(): void {
  const { cache, inFlight, walkEpoch } = state();
  const peerIds = new Set([
    ...cache.keys(),
    ...inFlight.keys(),
    ...walkEpoch.keys(),
  ]);
  for (const peerId of peerIds) bumpEpoch(peerId);
  cache.clear();
  inFlight.clear();
  state().walkCount = 0;
}

/** Tests-only: how many full namespace walks `getPeerUsage` performed. */
export function getPeerUsageWalkCount(): number {
  return state().walkCount;
}

/** Tests-only: wait for all in-flight usage walks (including background refreshes). */
export async function waitForPeerUsageWalksForTests(): Promise<void> {
  while (state().inFlight.size > 0) {
    await Promise.allSettled(
      [...state().inFlight.values()].map((walk) => walk.promise)
    );
  }
}
