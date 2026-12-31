import { count } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupConfigs, peers } from '@/lib/db/schema';

export type InstanceCounts = { peers: number; backupConfigs: number };

/** Pure rule shared by the API and tests. */
export function isFreshFromCounts(counts: InstanceCounts): boolean {
  return counts.peers === 0 && counts.backupConfigs === 0;
}

export async function readInstanceCounts(): Promise<InstanceCounts> {
  const [peerRow] = await db.select({ value: count() }).from(peers);
  const [configRow] = await db.select({ value: count() }).from(backupConfigs);
  return {
    peers: Number(peerRow?.value ?? 0),
    backupConfigs: Number(configRow?.value ?? 0),
  };
}

/** True when there are no friends and no backup configs (nothing to lose). */
export async function isFreshInstance(): Promise<boolean> {
  return isFreshFromCounts(await readInstanceCounts());
}

/**
 * Upload/S3/SSH recovery can also run after a friend kit was imported (one peer
 * row, no backups yet); anything with backups or several friends is not fresh.
 */
export function canRecoverFromCounts(counts: InstanceCounts): boolean {
  return counts.backupConfigs === 0 && counts.peers <= 1;
}
