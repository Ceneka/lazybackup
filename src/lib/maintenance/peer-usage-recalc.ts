import { peers } from '@/lib/db/schema'

export type PeerUsageRecalcPassResult = {
  peers: number
  recalculated: number
  failed: number
}

export type PeerUsageRecalcPassOptions = {
  /** Test seam: list peer ids (defaults to a DB query). */
  listPeerIds?: () => Promise<string[]>
  /** Test seam: recalculate one peer (defaults to locked full re-walk). */
  recalculate?: (peerId: string) => Promise<number>
  warn?: (message: string) => void
}

async function defaultListPeerIds(): Promise<string[]> {
  const { db } = await import('@/lib/db')
  const rows = await db.select({ id: peers.id }).from(peers)
  return rows.map((row) => row.id)
}

async function defaultRecalculate(peerId: string): Promise<number> {
  const [{ withPeerLock }, { recalculatePeerUsedBytes }] = await Promise.all([
    import('@/lib/peer/peer-lock'),
    import('@/lib/peer/storage'),
  ])
  // Drift correction only: not friend activity.
  return withPeerLock(peerId, () =>
    recalculatePeerUsedBytes(peerId, { activity: false })
  )
}

/**
 * Drift correction for the incremental peer usage cache: re-walk every peer's
 * namespace once, sequentially. A failing peer is logged and skipped so the
 * daily janitor always finishes.
 */
export async function runPeerUsageRecalcPass(
  options: PeerUsageRecalcPassOptions = {}
): Promise<PeerUsageRecalcPassResult> {
  const warn = options.warn ?? ((message: string) => console.warn(message))
  const listPeerIds = options.listPeerIds ?? defaultListPeerIds
  const recalculate = options.recalculate ?? defaultRecalculate
  const ids = await listPeerIds()
  let recalculated = 0
  let failed = 0
  for (const peerId of ids) {
    try {
      await recalculate(peerId)
      recalculated += 1
    } catch (error) {
      failed += 1
      warn(
        `Peer usage recalculation failed for ${peerId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  return { peers: ids.length, recalculated, failed }
}
