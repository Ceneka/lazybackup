import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { peers } from '@/lib/db/schema';
import { decodeRecoveryKit, type RecoveryKit } from '@/lib/peer/recovery-kit-codec';
import { hashPeerToken } from '@/lib/peer/tokens';
import { requestPeerInventory } from '@/lib/peer/inventory';
import { RecoveryError } from './errors';
import { isFreshFromCounts, readInstanceCounts } from './fresh';

/**
 * Recreate the friend's peer row from a kit. Allowed on a fresh instance, or
 * when the only row is this same friend and nothing is configured yet (a retry
 * after a failed inventory request). Refused otherwise.
 */
export async function importRecoveryKit(text: string): Promise<{ peerId: string; name: string }> {
  let kit: RecoveryKit;
  try {
    kit = decodeRecoveryKit(text);
  } catch (error) {
    throw new RecoveryError(error instanceof Error ? error.message : 'Invalid recovery kit');
  }

  const counts = await readInstanceCounts();
  if (!isFreshFromCounts(counts)) {
    const [only] = counts.backupConfigs === 0 && counts.peers === 1
      ? await db.select({ id: peers.id }).from(peers)
      : [];
    if (!only || only.id !== kit.peerId) {
      throw new RecoveryError(
        'This instance already has friends or backups. Recovery only runs on a fresh install.',
        409
      );
    }
  }

  const values = {
    name: kit.name || 'Friend',
    status: 'active' as const,
    transport: kit.transport,
    quotaBytes: kit.quotaBytes,
    remoteBaseUrl: kit.remoteBaseUrl,
    remotePeerId: kit.remotePeerId,
    outboundToken: null,
    inboundTokenHash: hashPeerToken(kit.token),
    inboundToken: kit.token,
    inboundTokenPrefix: kit.token.slice(0, 12) + '…',
    pendingInboundToken: null,
    pendingInboundTokenHash: null,
  };

  if (counts.peers === 0) {
    await db.insert(peers).values({ id: kit.peerId, usedBytes: 0, ...values });
  } else {
    await db.update(peers).set(values).where(eq(peers.id, kit.peerId));
  }

  await requestPeerInventory(kit.peerId);
  return { peerId: kit.peerId, name: values.name };
}
