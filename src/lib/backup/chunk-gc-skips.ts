import { db } from '@/lib/db'
import { settings } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'

/**
 * Consecutive runs whose chunk garbage collection was skipped, per backup.
 *
 * Skipping is the safe answer to anything GC cannot read, and one skip is
 * harmless. When it happens on every run the destination only grows, so the
 * streak is kept here for the run log and the Status page.
 */
export const CHUNK_GC_SKIPS_KEY = 'chunkGcSkips'

/** Streak length from which Status warns. */
export const CHUNK_GC_SKIP_WARN_AFTER = 3

export type ChunkGcSkip = {
  count: number
  /** First skipped run of the streak (ISO). */
  since: string
  reason: string
}

type SkipMap = Record<string, ChunkGcSkip>

export function parseChunkGcSkips(raw: string | null | undefined): SkipMap {
  if (!raw?.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const map: SkipMap = {}
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as Partial<ChunkGcSkip> | null
      if (
        typeof entry?.count === 'number' &&
        typeof entry.since === 'string' &&
        typeof entry.reason === 'string'
      ) {
        map[id] = { count: entry.count, since: entry.since, reason: entry.reason }
      }
    }
    return map
  } catch {
    return {}
  }
}

export async function loadChunkGcSkips(): Promise<SkipMap> {
  const row = await db.query.settings.findFirst({
    where: eq(settings.key, CHUNK_GC_SKIPS_KEY),
    columns: { value: true },
  })
  return parseChunkGcSkips(row?.value)
}

// Runs of different backups finish at the same time, from different copies of
// this module: serialize the read-modify-write of the shared entry.
type GlobalWithGcSkips = typeof globalThis & {
  __lazybackupChunkGcSkipQueue?: Promise<unknown>
}

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as GlobalWithGcSkips
  const next = (g.__lazybackupChunkGcSkipQueue ?? Promise.resolve()).then(fn, fn)
  g.__lazybackupChunkGcSkipQueue = next.catch(() => {})
  return next
}

async function save(map: SkipMap): Promise<void> {
  const value = JSON.stringify(map)
  const now = new Date()
  const updated = await db
    .update(settings)
    .set({ value, updatedAt: now })
    .where(eq(settings.key, CHUNK_GC_SKIPS_KEY))
    .returning({ id: settings.id })
  if (updated.length > 0) return
  await db.insert(settings).values({
    id: nanoid(),
    key: CHUNK_GC_SKIPS_KEY,
    value,
    createdAt: now,
    updatedAt: now,
  })
}

/**
 * Record the GC outcome of one run (`reason` null = GC ran) and return the
 * streak, or null when there is none. Never throws: bookkeeping must not
 * affect a backup that already landed.
 */
export async function recordChunkGcOutcome(
  configId: string,
  reason: string | null,
  now: Date = new Date()
): Promise<ChunkGcSkip | null> {
  try {
    return await serialized(async () => {
      const map = await loadChunkGcSkips()
      const previous = map[configId]
      if (reason === null) {
        if (!previous) return null
        delete map[configId]
        await save(map)
        return null
      }
      const entry: ChunkGcSkip = {
        count: (previous?.count ?? 0) + 1,
        since: previous?.since ?? now.toISOString(),
        reason: reason.replace(/\s+/g, ' ').trim().slice(0, 500),
      }
      map[configId] = entry
      await save(map)
      return entry
    })
  } catch (error) {
    console.warn(`Could not record the chunk GC outcome of ${configId}:`, error)
    return null
  }
}

/** Extra run-log line once skipping repeats; empty for the first skip. */
export function formatChunkGcStreak(entry: ChunkGcSkip | null): string {
  if (!entry || entry.count < 2) return ''
  return (
    `Chunk GC warning: skipped on the last ${entry.count} runs (since ${entry.since.slice(0, 10)}). ` +
    'Backups are not affected, but space of deleted data is not freed until this is fixed.'
  )
}
