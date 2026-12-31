import { db } from '@/lib/db'
import { servers } from '@/lib/db/schema'
import { eq } from 'drizzle-orm'
import { getActiveAgeKey } from '@/lib/crypto/keys'
import { missingEncryptionKeyMessage } from '@/lib/crypto/encryption-key-message'
import {
  jobTransfersThroughServer,
  passwordOnlyTransferError,
  TransferKeyRequiredError,
  type ServerAuth,
} from './transfer-keys'

async function loadServer(id: string): Promise<ServerAuth | null> {
  const row = await db.query.servers.findFirst({
    where: eq(servers.id, id),
    columns: { id: true, name: true, authType: true },
  })
  return row ?? null
}

/**
 * Throws when a backup moves data through a password-only server endpoint.
 * Every server source (path, Docker volume, database dump) streams over SSH
 * with an identity file, and every server destination receives the artifact
 * by rsync/scp. Test connection and read-only probes are not gated.
 */
export async function assertTransferServersHaveKeys(config: {
  sourceType?: string | null
  sourceKind?: string | null
  destinationKind?: string | null
  serverId?: string | null
  destinationServerId?: string | null
  server?: ServerAuth | null
  destinationServer?: ServerAuth | null
  enableEncryption?: boolean | null
}): Promise<void> {
  // Friend (peer) destinations always encrypt; any encrypted job needs an
  // active vault key or it only fails later, when it runs.
  if (
    (config.destinationKind === 'peer' || config.enableEncryption) &&
    config.sourceType !== 'lazybackup_instance' &&
    !(await getActiveAgeKey())
  ) {
    throw new TransferKeyRequiredError(
      missingEncryptionKeyMessage({
        peerDestination: config.destinationKind === 'peer',
      })
    )
  }

  if (!jobTransfersThroughServer(config)) return

  const toCheck: ServerAuth[] = []

  if (config.sourceKind === 'server') {
    const source =
      config.server ??
      (config.serverId ? await loadServer(config.serverId) : null)
    if (source) toCheck.push(source)
  }

  if (config.destinationKind === 'server') {
    const dest =
      config.destinationServer ??
      (config.destinationServerId
        ? await loadServer(config.destinationServerId)
        : null)
    if (dest) toCheck.push(dest)
  }

  const message = passwordOnlyTransferError(toCheck)
  if (message) {
    throw new TransferKeyRequiredError(message)
  }
}
