/**
 * The last version a friend really holds.
 *
 * A mailbox run counts as successful once it is staged, so retention can reach
 * its keep count with versions that never left this host. Until one of them
 * arrives, the newest delivered version is the only off-site copy and must
 * survive: retention does not pick it, and a delete that is already queued is
 * not offered to the friend.
 */
import { and, desc, eq, inArray, like } from 'drizzle-orm';
import { db } from '@/lib/db';
import { backupHistory } from '@/lib/db/schema';
import { chunkStoreOfManifestKey, readRunPacks } from './run-packs';
import { listStagedObjects } from './staging';

const QUERY_CHUNK = 500;

/**
 * Object key of this config's newest version that is completely on the friend's
 * disk, or null. A row that says "delivered" while one of its objects still
 * waits here (runs of older versions could) does not count.
 */
export async function newestDeliveredObjectKey(
  configId: string,
  peerId: string,
  stagedKeys?: ReadonlySet<string>
): Promise<string | null> {
  const prefix = `peer://${peerId}/`;
  const rows = await db
    .select({ artifactPath: backupHistory.artifactPath })
    .from(backupHistory)
    .where(
      and(
        eq(backupHistory.configId, configId),
        eq(backupHistory.status, 'success'),
        eq(backupHistory.artifactRemoved, false),
        eq(backupHistory.mailboxPending, false),
        like(backupHistory.artifactPath, `${prefix}%`)
      )
    )
    .orderBy(desc(backupHistory.startTime));
  if (rows.length === 0) return null;
  const staged =
    stagedKeys ?? new Set((await listStagedObjects(peerId)).map((object) => object.key));
  for (const row of rows) {
    if (!row.artifactPath?.startsWith(prefix)) continue; // `_` in a peer id is a LIKE wildcard
    const key = row.artifactPath.slice(prefix.length);
    if (staged.has(key)) continue;
    if (staged.size > 0 && chunkStoreOfManifestKey(key)) {
      const packs = await readRunPacks(peerId, key).catch(() => null);
      if (packs?.some((pack) => staged.has(pack.packKey) || pack.indexKeys.some((k) => staged.has(k)))) {
        continue;
      }
    }
    return key;
  }
  return null;
}

/**
 * Queued deletes that must wait: the newest delivered version of a config, plus
 * the chunk objects it may need. Versions whose history was deleted by the user
 * have no row any more, so those deletes always go out.
 */
export async function heldMailboxDeletes(
  peerId: string,
  pendingKeys: string[]
): Promise<Set<string>> {
  const held = new Set<string>();
  const prefix = `peer://${peerId}/`;
  const configIds = new Set<string>();
  for (let i = 0; i < pendingKeys.length; i += QUERY_CHUNK) {
    const rows = await db
      .selectDistinct({ configId: backupHistory.configId })
      .from(backupHistory)
      .where(
        and(
          eq(backupHistory.status, 'success'),
          eq(backupHistory.artifactRemoved, false),
          inArray(
            backupHistory.artifactPath,
            pendingKeys.slice(i, i + QUERY_CHUNK).map((key) => `${prefix}${key}`)
          )
        )
      );
    for (const row of rows) if (row.configId) configIds.add(row.configId);
  }
  if (configIds.size === 0) return held;

  const pending = new Set(pendingKeys);
  const staged = new Set((await listStagedObjects(peerId)).map((object) => object.key));
  for (const configId of configIds) {
    const key = await newestDeliveredObjectKey(configId, peerId, staged);
    if (!key || !pending.has(key)) continue;
    held.add(key);
    const store = chunkStoreOfManifestKey(key);
    if (!store) continue;
    for (const other of pendingKeys) {
      if (other.startsWith(`${store.storePrefix}/`)) held.add(other);
    }
  }
  return held;
}
