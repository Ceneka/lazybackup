import { beforeAll, describe, expect, test } from 'bun:test'
import { parsePublicKey } from './authorize-key'
import {
  convertKeyComment,
  convertServerToKeyAuth,
  type ConvertKeyServer,
  type ConvertServerToKeyDeps,
} from './convert-to-key'
import { generateStoredEd25519KeyPair } from './generate-key'

const server: ConvertKeyServer = {
  id: 'srv-1',
  name: 'Legacy Web',
  host: '127.0.0.1',
  port: 22,
  username: 'lazybackup',
  authType: 'password',
  password: 'saved-password',
}

let pair: { privateKey: string; publicKey: string }

beforeAll(async () => {
  pair = await generateStoredEd25519KeyPair('lazybackup@test')
})

type Calls = {
  comments: string[]
  created: Array<{ id: string; name: string; privateKeyContent: string }>
  deleted: string[]
  authorized: Array<[string, string]>
  revoked: Array<[string, string]>
  promoted: Array<[string, string]>
  targets: Array<Record<string, unknown>>
  executed: string[]
  disposed: number
}

function setup(overrides: Partial<ConvertServerToKeyDeps> = {}) {
  const calls: Calls = {
    comments: [],
    created: [],
    deleted: [],
    authorized: [],
    revoked: [],
    promoted: [],
    targets: [],
    executed: [],
    disposed: 0,
  }
  const deps: ConvertServerToKeyDeps = {
    loadServer: async () => server,
    keyNameTaken: async () => false,
    generateKeyPair: async (comment) => {
      calls.comments.push(comment)
      return pair
    },
    createKey: async (input) => {
      calls.created.push(input)
    },
    deleteKey: async (id) => {
      calls.deleted.push(id)
    },
    authorize: async (serverId, publicKey) => {
      calls.authorized.push([serverId, publicKey])
    },
    revoke: async (serverId, publicKey) => {
      calls.revoked.push([serverId, publicKey])
    },
    openSession: async (target) => {
      calls.targets.push(target as unknown as Record<string, unknown>)
      return {
        execCommand: async (command) => {
          calls.executed.push(command)
          return { code: 0, stdout: '', stderr: '' }
        },
        disposeAsync: async () => {
          calls.disposed += 1
        },
      }
    },
    promote: async (serverId, sshKeyId) => {
      calls.promoted.push([serverId, sshKeyId])
      return true
    },
    ...overrides,
  }
  return { deps, calls }
}

describe('convertKeyComment', () => {
  test('slugifies the server name into the accepted comment alphabet', () => {
    expect(convertKeyComment('Legacy Web')).toBe('lazybackup@legacy-web')
    expect(convertKeyComment('  Prod (EU) / db  ')).toBe('lazybackup@prod-eu-db')
    expect(convertKeyComment('💥')).toBe('lazybackup@server')
  })
})

describe('convertServerToKeyAuth', () => {
  test('generates, installs, verifies, and promotes the server', async () => {
    const { deps, calls } = setup()
    const result = await convertServerToKeyAuth(server.id, deps)

    expect(calls.comments).toEqual(['lazybackup@legacy-web'])
    expect(calls.created).toHaveLength(1)
    expect(calls.created[0].name).toBe('Legacy Web (LazyBackup)')
    expect(calls.created[0].privateKeyContent).toBe(pair.privateKey)
    expect(calls.authorized).toEqual([[server.id, pair.publicKey]])
    expect(calls.targets).toEqual([
      {
        host: server.host,
        port: server.port,
        username: server.username,
        authType: 'key',
        sshKeyId: calls.created[0].id,
        password: null,
        privateKey: null,
        systemKeyPath: null,
      },
    ])
    expect(calls.executed).toEqual(['true'])
    expect(calls.disposed).toBe(1)
    expect(calls.promoted).toEqual([[server.id, calls.created[0].id]])
    expect(result).toEqual({
      serverId: server.id,
      sshKeyId: calls.created[0].id,
      fingerprint: parsePublicKey(pair.publicKey).fingerprint,
    })
  })

  test('disambiguates the vault key name', async () => {
    const names: string[] = []
    const { deps, calls } = setup({
      keyNameTaken: async (name) => {
        names.push(name)
        return names.length === 1
      },
    })
    await convertServerToKeyAuth(server.id, deps)
    expect(calls.created[0].name).toBe('Legacy Web (LazyBackup) (2)')
  })

  test('is a 404 when the server does not exist', async () => {
    const { deps, calls } = setup({ loadServer: async () => null })
    await expect(convertServerToKeyAuth('missing', deps)).rejects.toMatchObject({
      status: 404,
    })
    expect(calls.created).toHaveLength(0)
  })

  test('is a 409 when the server already uses a key', async () => {
    const { deps, calls } = setup({
      loadServer: async () => ({ ...server, authType: 'key' as const }),
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toMatchObject({
      status: 409,
    })
    expect(calls.comments).toEqual([])
  })

  test('is a 409 when no password is stored', async () => {
    const { deps, calls } = setup({
      loadServer: async () => ({ ...server, password: null }),
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toMatchObject({
      status: 409,
    })
    expect(calls.created).toHaveLength(0)
  })

  test('authorize failure removes the new vault row and never verifies', async () => {
    const { deps, calls } = setup({
      authorize: async () => {
        throw new Error('Permission denied (publickey,password)')
      },
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toMatchObject({
      status: 502,
    })
    expect(calls.created).toHaveLength(1)
    expect(calls.deleted).toEqual([calls.created[0].id])
    expect(calls.revoked).toEqual([])
    expect(calls.targets).toEqual([])
    expect(calls.promoted).toEqual([])
  })

  test('verification failure revokes the key and deletes the row', async () => {
    const { deps, calls } = setup({
      openSession: async (target) => {
        calls.targets.push(target as unknown as Record<string, unknown>)
        return {
          execCommand: async () => ({ code: 255, stdout: '', stderr: 'Permission denied' }),
          disposeAsync: async () => {
            calls.disposed += 1
          },
        }
      },
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toThrow(
      /Could not switch "Legacy Web" to SSH key login.*Permission denied/
    )
    expect(calls.revoked).toEqual([[server.id, pair.publicKey]])
    expect(calls.deleted).toEqual([calls.created[0].id])
    expect(calls.disposed).toBe(1)
    expect(calls.promoted).toEqual([])
  })

  test('a session that cannot start also rolls back', async () => {
    const { deps, calls } = setup({
      openSession: async () => {
        throw new Error('ssh: connect to host 127.0.0.1 port 22: Connection refused')
      },
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toMatchObject({
      status: 502,
    })
    expect(calls.revoked).toEqual([[server.id, pair.publicKey]])
    expect(calls.deleted).toEqual([calls.created[0].id])
  })

  test('a concurrent change (promote returns false) rolls back with a 409', async () => {
    const { deps, calls } = setup({ promote: async () => false })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toMatchObject({
      status: 409,
    })
    expect(calls.revoked).toEqual([[server.id, pair.publicKey]])
    expect(calls.deleted).toEqual([calls.created[0].id])
  })

  test('reports an incomplete rollback when the revoke also fails', async () => {
    const { deps } = setup({
      openSession: async () => ({
        execCommand: async () => ({ code: 255, stdout: '', stderr: 'denied' }),
        disposeAsync: async () => {},
      }),
      revoke: async () => {
        throw new Error('connection lost')
      },
    })
    await expect(convertServerToKeyAuth(server.id, deps)).rejects.toThrow(
      /Rollback incomplete: the public key could not be removed from the server/
    )
  })
})
