import { db } from '@/lib/db'
import { servers, sshKeys } from '@/lib/db/schema'
import { and, eq } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import {
  parsePublicKey,
  updateAuthorizedKeyOnServer,
} from './authorize-key'
import { generateStoredEd25519KeyPair } from './generate-key'
import { openSshSession, type SshSessionTarget } from './session'

type ServerRow = typeof servers.$inferSelect

/** Endpoint + credential fields the conversion reads (a full server row fits). */
export type ConvertKeyServer = Pick<
  ServerRow,
  'id' | 'name' | 'host' | 'port' | 'username' | 'authType' | 'password'
>

export class ConvertServerToKeyError extends Error {
  readonly status: 404 | 409 | 502

  constructor(message: string, status: 404 | 409 | 502) {
    super(message)
    this.name = 'ConvertServerToKeyError'
    this.status = status
  }
}

export type ConvertKeySession = {
  execCommand(command: string): Promise<{
    code: number | null
    stdout?: string
    stderr?: string
  }>
  disposeAsync(): Promise<void>
}

/**
 * Effects the conversion needs. Injected so tests can drive the flow without
 * a real database, ssh-keygen, or SSH server (and without global mocks).
 */
export type ConvertServerToKeyDeps = {
  loadServer(serverId: string): Promise<ConvertKeyServer | null>
  generateKeyPair(
    comment: string
  ): Promise<{ privateKey: string; publicKey: string }>
  keyNameTaken(name: string): Promise<boolean>
  createKey(input: {
    id: string
    name: string
    privateKeyContent: string
    createdAt: Date
    updatedAt: Date
  }): Promise<void>
  deleteKey(id: string): Promise<void>
  authorize(serverId: string, publicKey: string): Promise<unknown>
  revoke(serverId: string, publicKey: string): Promise<unknown>
  openSession(target: SshSessionTarget): Promise<ConvertKeySession>
  /** Conditional (still password auth) switch to key auth. True when a row changed. */
  promote(serverId: string, sshKeyId: string): Promise<boolean>
}

/** `lazybackup@<slug>` stays inside the strict comment alphabet parsePublicKey accepts. */
export function convertKeyComment(serverName: string): string {
  const slug = serverName
    .toLowerCase()
    .replace(/[^a-z0-9@._:+-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80)
  return `lazybackup@${slug || 'server'}`
}

async function uniqueKeyName(
  base: string,
  taken: (name: string) => Promise<boolean>
): Promise<string> {
  const first = base.slice(0, 120)
  if (!(await taken(first))) return first
  for (let i = 2; i <= 100; i += 1) {
    const candidate = `${first.slice(0, 116)} (${i})`
    if (!(await taken(candidate))) return candidate
  }
  throw new ConvertServerToKeyError(
    `Could not find an unused name for the new SSH key "${base}". Rename or delete an existing key first.`,
    409
  )
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const defaultDeps: ConvertServerToKeyDeps = {
  generateKeyPair: (comment) => generateStoredEd25519KeyPair(comment),
  loadServer: async (serverId) => {
    const row = await db.query.servers.findFirst({
      where: eq(servers.id, serverId),
    })
    return row ?? null
  },
  keyNameTaken: async (name) => {
    const row = await db.query.sshKeys.findFirst({
      where: eq(sshKeys.name, name),
      columns: { id: true },
    })
    return Boolean(row)
  },
  createKey: async (input) => {
    await db.insert(sshKeys).values(input)
  },
  deleteKey: async (id) => {
    await db.delete(sshKeys).where(eq(sshKeys.id, id))
  },
  authorize: (serverId, publicKey) =>
    updateAuthorizedKeyOnServer(serverId, publicKey, 'authorize'),
  revoke: (serverId, publicKey) =>
    updateAuthorizedKeyOnServer(serverId, publicKey, 'revoke'),
  openSession: (target) => openSshSession(target),
  promote: async (serverId, sshKeyId) => {
    const rows = await db
      .update(servers)
      .set({
        authType: 'key',
        sshKeyId,
        password: null,
        privateKey: null,
        systemKeyPath: null,
        updatedAt: new Date(),
      })
      .where(and(eq(servers.id, serverId), eq(servers.authType, 'password')))
      .returning({ id: servers.id })
    return rows.length > 0
  },
}

/**
 * Generate an Ed25519 key in the vault, install it with the stored password,
 * verify key login, and switch the server to `authType='key'`.
 *
 * The server's own password login is untouched (the key is added to
 * `authorized_keys`); LazyBackup stops storing the password. Any failure
 * after installation rolls the key back, best effort.
 */
export async function convertServerToKeyAuth(
  serverId: string,
  overrides: Partial<ConvertServerToKeyDeps> = {}
): Promise<{ serverId: string; sshKeyId: string; fingerprint: string }> {
  const deps: ConvertServerToKeyDeps = { ...defaultDeps, ...overrides }
  const server = await deps.loadServer(serverId)
  if (!server) {
    throw new ConvertServerToKeyError(`Server not found: ${serverId}`, 404)
  }
  if (server.authType !== 'password') {
    throw new ConvertServerToKeyError(
      `Server "${server.name}" already uses key authentication.`,
      409
    )
  }
  if (!server.password?.trim()) {
    throw new ConvertServerToKeyError(
      `Server "${server.name}" has no saved password. Edit the server and save its password first.`,
      409
    )
  }

  let generated: { privateKey: string; publicKey: string }
  let fingerprint: string
  try {
    generated = await deps.generateKeyPair(convertKeyComment(server.name))
    fingerprint = parsePublicKey(generated.publicKey).fingerprint
  } catch (error) {
    throw new ConvertServerToKeyError(
      `Could not create an SSH key for "${server.name}": ${errorDetail(error)}`,
      502
    )
  }

  const sshKeyId = nanoid()
  const keyName = await uniqueKeyName(`${server.name} (LazyBackup)`, deps.keyNameTaken)
  try {
    await deps.createKey({
      id: sshKeyId,
      name: keyName,
      privateKeyContent: generated.privateKey,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
  } catch (error) {
    throw new ConvertServerToKeyError(
      `Could not store the new SSH key for "${server.name}": ${errorDetail(error)}`,
      502
    )
  }

  let installed = false

  const rollback = async (): Promise<string[]> => {
    const notes: string[] = []
    if (installed) {
      try {
        await deps.revoke(serverId, generated.publicKey)
      } catch {
        notes.push('the public key could not be removed from the server')
      }
    }
    try {
      await deps.deleteKey(sshKeyId)
    } catch {
      notes.push('the vault entry could not be removed')
    }
    return notes
  }

  try {
    await deps.authorize(serverId, generated.publicKey)
    installed = true

    const session = await deps.openSession({
      host: server.host,
      port: server.port,
      username: server.username,
      authType: 'key',
      sshKeyId,
      password: null,
      privateKey: null,
      systemKeyPath: null,
    })
    let check: Awaited<ReturnType<ConvertKeySession['execCommand']>>
    try {
      check = await session.execCommand('true')
    } finally {
      await session.disposeAsync().catch(() => {})
    }
    if (check.code !== 0) {
      const detail = (check.stderr || check.stdout || '').trim().slice(0, 300)
      throw new Error(
        `key login did not succeed (exit ${check.code ?? '?'})${detail ? `: ${detail}` : ''}`
      )
    }

    if (!(await deps.promote(serverId, sshKeyId))) {
      throw new ConvertServerToKeyError(
        `Server "${server.name}" changed while switching to key authentication (it is no longer password-based or was deleted). Nothing was changed.`,
        409
      )
    }

    return { serverId, sshKeyId, fingerprint }
  } catch (error) {
    const notes = await rollback()
    if (error instanceof ConvertServerToKeyError) {
      throw error
    }
    throw new ConvertServerToKeyError(
      `Could not switch "${server.name}" to SSH key login: ${errorDetail(error)}. Check that sshd accepts public keys (PubkeyAuthentication yes), reads AuthorizedKeysFile from ~/.ssh/authorized_keys, and that the home directory is not writable by others.${
        notes.length > 0 ? ` Rollback incomplete: ${notes.join('; ')}.` : ' The temporary key was rolled back.'
      }`,
      502
    )
  }
}
