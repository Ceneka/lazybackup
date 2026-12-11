export const TRANSFER_NEEDS_KEY =
  'Backups that move files over SSH need key authentication on every server endpoint. Password auth still works for Test connection, listing volumes/containers, and remote commands.'

export type ServerAuth = {
  id?: string | null
  name?: string | null
  authType: string
}

/**
 * Any job that moves backup data through a server endpoint needs a key:
 * - a server source always streams a path tree, Docker volume archive, or
 *   database dump over SSH with an identity file;
 * - a server destination always receives the artifact by rsync/scp.
 *
 * S3, peer, and local endpoints do not involve SSH. `sourceType` does not
 * matter here: every server-source type transfer needs the key, and every
 * server destination is written through an identity file.
 */
export function jobTransfersThroughServer(input: {
  sourceKind?: string | null
  destinationKind?: string | null
}): boolean {
  return input.sourceKind === 'server' || input.destinationKind === 'server'
}

export function passwordOnlyTransferError(
  serversToCheck: ServerAuth[]
): string | null {
  const bad = serversToCheck.filter((s) => s.authType === 'password')
  if (bad.length === 0) return null
  const names = bad.map((s) => `"${s.name?.trim() || 'server'}"`).join(', ')
  const verb = bad.length === 1 ? 'uses' : 'use'
  return `${names} ${verb} password login. Backups that move files over SSH need key authentication — open the server in Connections and use "Switch to SSH key".`
}

export class TransferKeyRequiredError extends Error {
  readonly status = 400

  constructor(message: string = TRANSFER_NEEDS_KEY) {
    super(message)
    this.name = 'TransferKeyRequiredError'
  }
}
