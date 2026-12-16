import { dirStats, peerDataDir, type PeerNamespaceStats } from './namespace';

export type PeerUsage = PeerNamespaceStats;

type CachedPeerUsage = PeerUsage & { dir: string };

type InFlightWalk = {
  dir: string;
  promise: Promise<PeerUsage>;
};

/**
 * All state lives in one globalThis slot: Next.js may load this module in
 * several bundles (instrumentation, route handlers), and the cache, in-flight
 * walks and epochs must agree across them.
 */
type PeerUsageState = {
  cache: Map<string, CachedPeerUsage>;
  /** Coalesce concurrent cold-cache walks for the same peer namespace. */
  inFlight: Map<string, InFlightWalk>;
  /** Bumped on invalidation/cold mutation so an older walk never caches a stale count. */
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

function bumpEpoch(peerId: string): number {
  const { walkEpoch } = state();
  const next = (walkEpoch.get(peerId) ?? 0) + 1;
  walkEpoch.set(peerId, next);
  return next;
}

async function walkPeerUsage(peerId: string, dir: string): Promise<PeerUsage> {
  const { walkEpoch } = state();
  const epoch = walkEpoch.get(peerId) ?? 0;
  state().walkCount += 1;
  const stats = await dirStats(dir);
  // Cache only when nothing invalidated the namespace (or switched storage root)
  // while the walk was in flight.
  if ((walkEpoch.get(peerId) ?? 0) === epoch && peerDataDir(peerId) === dir) {
    usageCache().set(peerId, { ...copyStats(stats), dir });
  }
  return copyStats(stats);
}

/**
 * Exact current namespace usage for a peer. Warm cache reads are O(1); a miss
 * (or first operation) walks the namespace once and caches the totals.
 */
export async function getPeerUsage(peerId: string): Promise<PeerUsage> {
  const dir = peerDataDir(peerId);
  const cache = usageCache();
  const cached = cache.get(peerId);
  if (cached && cached.dir === dir) return copyStats(cached);
  if (cached) cache.delete(peerId);

  const { inFlight } = state();
  const pending = inFlight.get(peerId);
  if (pending && pending.dir === dir) return copyStats(await pending.promise);

  let promise: Promise<PeerUsage>;
  promise = walkPeerUsage(peerId, dir).finally(() => {
    if (inFlight.get(peerId)?.promise === promise) inFlight.delete(peerId);
  });
  inFlight.set(peerId, { dir, promise });
  return copyStats(await promise);
}

/**
 * Adjust the cached totals after a namespace mutation. A cold cache is left
 * untouched (the next read walks); a delta that would go negative drops the
 * entry instead of clamping, so drift self-corrects on the next read.
 */
export function applyPeerUsageDelta(
  peerId: string,
  delta: Partial<PeerUsage>
): void {
  const cache = usageCache();
  const cached = cache.get(peerId);
  if (!cached || cached.dir !== peerDataDir(peerId)) {
    // Cold cache: a walk running outside the peer lock (e.g. a sync report)
    // may or may not have seen this mutation, so it must not cache its result.
    bumpEpoch(peerId);
    return;
  }
  const next = {
    bytes: cached.bytes + (delta.bytes ?? 0),
    files: cached.files + (delta.files ?? 0),
    dirs: cached.dirs + (delta.dirs ?? 0),
  };
  if (next.bytes < 0 || next.files < 0 || next.dirs < 0) {
    cache.delete(peerId);
    return;
  }
  cache.set(peerId, { ...next, dir: cached.dir });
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
