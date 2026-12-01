import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import { startInboundTokenRotation } from './pairing';
import { recoveryKitSchema, type RecoveryKit } from './recovery-kit-codec';

export {
  decodeRecoveryKit,
  encodeRecoveryKit,
  RECOVERY_KIT_PREFIX,
  recoveryKitSchema,
} from './recovery-kit-codec';
export type { RecoveryKit, RecoveryKitInput } from './recovery-kit-codec';

export type RecoveryKitResult =
  | { status: 'ready'; kit: RecoveryKit }
  | { status: 'rotating' };

/**
 * Build a kit for an active peer. Legacy pairs (no plaintext inbound token)
 * start a token rotation instead; the kit becomes available once the friend's
 * agent has picked up the new token.
 */
export async function buildRecoveryKit(peerId: string): Promise<RecoveryKitResult> {
  const row = await db.query.peers.findFirst({ where: eq(peers.id, peerId) });
  if (!row) {
    throw new Error('Peer not found');
  }
  if (row.status !== 'active') {
    throw new Error('Peer is not active. Re-pair it before making a recovery kit.');
  }
  if (row.inboundToken) {
    return {
      status: 'ready',
      kit: kitFromRow(row, row.inboundToken),
    };
  }
  await startInboundTokenRotation(row.id);
  return { status: 'rotating' };
}

function kitFromRow(
  row: typeof peers.$inferSelect,
  token: string
): RecoveryKit {
  return recoveryKitSchema.parse({
    v: 1,
    peerId: row.id,
    name: row.name,
    token,
    quotaBytes: row.quotaBytes,
    transport: row.transport === 'direct' ? 'direct' : 'mailbox',
    remotePeerId: row.remotePeerId ?? null,
    remoteBaseUrl: row.remoteBaseUrl,
    createdAt: new Date().toISOString(),
  });
}
