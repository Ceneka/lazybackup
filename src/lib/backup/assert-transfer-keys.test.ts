import { afterAll, describe, expect, mock, test } from 'bun:test'
import * as keysModule from '@/lib/crypto/keys'

// Bun patches module namespaces in place when mocking: snapshot real exports
// first so afterAll can restore them for other test files.
const realKeys = { ...keysModule }

let activeKey: unknown = null
mock.module('@/lib/crypto/keys', () => ({
  ...realKeys,
  getActiveAgeKey: async () => activeKey,
}))

const { assertTransferServersHaveKeys } = await import('./assert-transfer-keys')

afterAll(() => {
  mock.module('@/lib/crypto/keys', () => realKeys)
})

describe('assertTransferServersHaveKeys encryption preflight', () => {
  test('refuses a friend destination without an active vault key', async () => {
    activeKey = null
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'local',
        destinationKind: 'peer',
      })
    ).rejects.toThrow(/Create an encryption key first/)
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'local',
        destinationKind: 'peer',
      })
    ).rejects.toThrow(/Friend destinations always encrypt/)
  })

  test('refuses encryption on any destination without an active key', async () => {
    activeKey = null
    let message = ''
    try {
      await assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'local',
        destinationKind: 'local',
        enableEncryption: true,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toMatch(/Create an encryption key first/)
    expect(message).toMatch(/Settings → Encryption/)
    expect(message).not.toMatch(/Friend destinations/)
  })

  test('passes once a vault key exists', async () => {
    activeKey = { id: 'k1', status: 'active' }
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'local',
        destinationKind: 'peer',
      })
    ).resolves.toBeUndefined()
  })

  test('unencrypted local jobs and instance backups need no vault key', async () => {
    activeKey = null
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'local',
        destinationKind: 'local',
        enableEncryption: false,
      })
    ).resolves.toBeUndefined()
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'lazybackup_instance',
        sourceKind: 'local',
        destinationKind: 'local',
        enableEncryption: true,
      })
    ).resolves.toBeUndefined()
  })
})

describe('assertTransferServersHaveKeys transfer preflight', () => {
  const password = { id: 's1', name: 'Legacy', authType: 'password' }
  const key = { id: 's2', name: 'Prod', authType: 'key' }

  test('refuses a password-only server source for path, volume, and database jobs', async () => {
    activeKey = null
    for (const sourceType of ['path', 'docker_volume', 'database'] as const) {
      await expect(
        assertTransferServersHaveKeys({
          sourceType,
          sourceKind: 'server',
          destinationKind: 'local',
          server: password,
        })
      ).rejects.toThrow(/"Legacy" uses password login/)
    }
  })

  test('refuses a password-only server source even when the S3/peer destination needs no key', async () => {
    for (const destinationKind of ['s3', 'peer'] as const) {
      activeKey = destinationKind === 'peer' ? { id: 'k1', status: 'active' } : null
      await expect(
        assertTransferServersHaveKeys({
          sourceType: 'path',
          sourceKind: 'server',
          destinationKind,
          server: password,
        })
      ).rejects.toThrow(/"Legacy" uses password login/)
    }
    activeKey = null
  })

  test('refuses a password-only server destination for every source type', async () => {
    activeKey = null
    for (const sourceType of [
      'path',
      'docker_volume',
      'database',
      'git_repo',
      'lazybackup_instance',
    ] as const) {
      await expect(
        assertTransferServersHaveKeys({
          sourceType,
          sourceKind: 'local',
          destinationKind: 'server',
          destinationServer: password,
        })
      ).rejects.toThrow(/"Legacy" uses password login/)
    }
  })

  test('passes when both server endpoints use keys', async () => {
    activeKey = null
    await expect(
      assertTransferServersHaveKeys({
        sourceType: 'path',
        sourceKind: 'server',
        destinationKind: 'server',
        server: key,
        destinationServer: key,
      })
    ).resolves.toBeUndefined()
  })
})
