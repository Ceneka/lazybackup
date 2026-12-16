import { describe, expect, test } from 'bun:test'
import { runPeerUsageRecalcPass } from './peer-usage-recalc'

describe('runPeerUsageRecalcPass', () => {
  test('recalculates every peer sequentially and logs per-peer errors', async () => {
    const order: string[] = []
    const warnings: string[] = []
    const result = await runPeerUsageRecalcPass({
      listPeerIds: async () => ['peer_a', 'peer_b', 'peer_c'],
      recalculate: async (peerId) => {
        order.push(peerId)
        if (peerId === 'peer_b') throw new Error('boom')
        return 1
      },
      warn: (message) => warnings.push(message),
    })
    expect(order).toEqual(['peer_a', 'peer_b', 'peer_c'])
    expect(result).toEqual({ peers: 3, recalculated: 2, failed: 1 })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('peer_b: boom')
  })
})
