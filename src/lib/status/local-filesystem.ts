import fs from 'fs/promises'
import path from 'path'
import { expandLocalPath } from '@/lib/backup/local-paths'
import { nearestExistingDir } from '@/lib/peer/disk'

/** Magic numbers from statfs(2) `f_type` for network filesystems. */
export const NETWORK_FILESYSTEM_TYPES = new Set<number>([
  0x6969, // NFS
  0x517b, // SMB
  0xff534d42, // CIFS
  0xfe534d42, // SMB2
])
export const FUSE_FILESYSTEM_TYPE = 0x65735546

export type LocalFilesystemKind = 'local' | 'network' | 'fuse' | 'unknown'

/**
 * Classify statfs `type`. Only a known non-network, non-FUSE filesystem counts
 * as this host's disk: FUSE can be a network mount (sshfs, rclone, cloud
 * drives), so it is treated as unknown and not warned about.
 */
export function classifyLocalFilesystemType(
  type: number | bigint | null | undefined
): LocalFilesystemKind {
  if (type == null) return 'unknown'
  const value = typeof type === 'bigint' ? Number(type) : type
  if (!Number.isFinite(value) || value <= 0) return 'unknown'
  if (value === FUSE_FILESYSTEM_TYPE) return 'fuse'
  if (NETWORK_FILESYSTEM_TYPES.has(value)) return 'network'
  return 'local'
}

export type LocalStatfsResult = { type?: number | bigint | null }
export type LocalStatfsFn = (dir: string) => Promise<LocalStatfsResult>

export type LocalFilesystemProbeOptions = {
  statfn?: LocalStatfsFn
  /** A dead mount must not hang Status. */
  timeoutMs?: number
}

/** Uncached statfs probe with a short timeout; unknown on any error. */
export async function probeLocalFilesystemKind(
  destinationPath: string,
  options: LocalFilesystemProbeOptions = {}
): Promise<LocalFilesystemKind> {
  const statfn = options.statfn ?? ((dir: string) => fs.statfs(dir))
  const timeoutMs = options.timeoutMs ?? 500
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('statfs timeout')), timeoutMs)
  })
  try {
    const resolved = expandLocalPath(destinationPath)
    const target = await Promise.race([nearestExistingDir(resolved), timeout])
    const stats = await Promise.race([statfn(target), timeout])
    return classifyLocalFilesystemType(stats?.type)
  } catch {
    return 'unknown'
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const CACHE_TTL_MS = 5 * 60 * 1000

type CacheEntry = { kind: LocalFilesystemKind; at: number }
type LocalFsCache = {
  entries: Map<string, CacheEntry>
  inflight: Map<string, Promise<LocalFilesystemKind>>
}

function cache(): LocalFsCache {
  const g = globalThis as typeof globalThis & { __lazybackupStatusLocalFs?: LocalFsCache }
  return (g.__lazybackupStatusLocalFs ??= { entries: new Map(), inflight: new Map() })
}

/** Test hook: forget cached filesystem probes. */
export function resetLocalFilesystemCache(): void {
  const g = globalThis as typeof globalThis & { __lazybackupStatusLocalFs?: LocalFsCache }
  g.__lazybackupStatusLocalFs = { entries: new Map(), inflight: new Map() }
}

function cacheKey(destinationPath: string): string {
  try {
    return path.resolve(expandLocalPath(destinationPath))
  } catch {
    return destinationPath
  }
}

/**
 * Cached and de-duplicated per local destination path: Status refreshes every
 * minute and several backups may share one destination root.
 */
export async function localDestinationFilesystemKind(
  destinationPath: string,
  options: {
    now?: () => number
    cacheTtlMs?: number
    /** Test seam; production uses the statfs probe above. */
    probe?: (path: string) => Promise<LocalFilesystemKind>
  } = {}
): Promise<LocalFilesystemKind> {
  const store = cache()
  const key = cacheKey(destinationPath)
  const now = options.now ?? Date.now
  const ttl = options.cacheTtlMs ?? CACHE_TTL_MS
  const entry = store.entries.get(key)
  if (entry && now() - entry.at < ttl) return entry.kind
  const pending = store.inflight.get(key)
  if (pending) return pending
  const probe = options.probe ?? ((target: string) => probeLocalFilesystemKind(target))
  const promise = probe(key)
    .then((kind) => {
      store.entries.set(key, { kind, at: now() })
      return kind
    })
    .finally(() => {
      store.inflight.delete(key)
    })
  store.inflight.set(key, promise)
  return promise
}

/** True only for a known local disk; network, FUSE and unknown are not this host's disk. */
export async function localDestinationIsThisHost(
  destinationPath: string
): Promise<boolean> {
  return (await localDestinationFilesystemKind(destinationPath)) === 'local'
}
