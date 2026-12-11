import { gitRepos, servers, sshKeys } from '@/lib/db/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';

/**
 * Keys generated from a server/Git form are saved immediately (the user has to
 * paste the public key on the host / Git host before testing). They stay
 * `provisional` until a server or Git repository references them; ones nothing
 * ever uses are removed 24 h after creation.
 */
export const PROVISIONAL_KEY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type ProvisionalKeyCandidate = {
  id: string;
  provisional: boolean;
  /** DB rows use Date (timestamp mode); plain epoch millis are accepted too. */
  createdAt: Date | number;
};

export type ProvisionalSweepPlan = {
  /** Old provisional keys some server/repo now references: clear the flag. */
  claimIds: string[];
  /** Old provisional keys nothing references: delete them. */
  deleteIds: string[];
};

/** Pure selection logic for the sweep, so it can be tested without a DB. */
export function planProvisionalSweep(
  keys: readonly ProvisionalKeyCandidate[],
  referencedIds: Iterable<string>,
  now: Date | number = Date.now(),
  maxAgeMs: number = PROVISIONAL_KEY_MAX_AGE_MS
): ProvisionalSweepPlan {
  const referenced = new Set(referencedIds);
  const nowMs = now instanceof Date ? now.getTime() : now;
  const cutoff = nowMs - maxAgeMs;
  const claimIds: string[] = [];
  const deleteIds: string[] = [];

  for (const key of keys) {
    if (!key.provisional) continue;
    const createdMs =
      key.createdAt instanceof Date ? key.createdAt.getTime() : Number(key.createdAt);
    if (!Number.isFinite(createdMs) || createdMs > cutoff) continue;
    if (referenced.has(key.id)) claimIds.push(key.id);
    else deleteIds.push(key.id);
  }

  return { claimIds, deleteIds };
}

/**
 * Mark a key as really used: no longer provisional, so the sweep leaves it
 * alone. No-op for empty ids and `system:` paths (those are not DB rows).
 */
export async function claimSshKey(id: string | null | undefined): Promise<void> {
  const keyId = id?.trim();
  if (!keyId || keyId.startsWith('system:')) return;

  try {
    const { db } = await import('@/lib/db');
    await db
      .update(sshKeys)
      .set({ provisional: false })
      .where(and(eq(sshKeys.id, keyId), eq(sshKeys.provisional, true)));
  } catch (error) {
    // Cleanup metadata only: never fail the server/repo write over this.
    console.error(`Failed to mark SSH key ${keyId} as used:`, error);
  }
}

/**
 * Claim old provisional keys that are now referenced and delete the rest.
 * Returns how many keys were claimed/deleted.
 */
export async function sweepProvisionalSshKeys(options: {
  now?: Date | number;
  maxAgeMs?: number;
} = {}): Promise<{ claimed: number; deleted: number }> {
  const maxAgeMs = options.maxAgeMs ?? PROVISIONAL_KEY_MAX_AGE_MS;
  const now = options.now ?? Date.now();
  const { db } = await import('@/lib/db');

  const candidates = await db
    .select({
      id: sshKeys.id,
      provisional: sshKeys.provisional,
      createdAt: sshKeys.createdAt,
    })
    .from(sshKeys)
    .where(eq(sshKeys.provisional, true));

  if (candidates.length === 0) return { claimed: 0, deleted: 0 };

  const [serverRefs, repoRefs] = await Promise.all([
    db.select({ sshKeyId: servers.sshKeyId }).from(servers),
    db.select({ sshKeyId: gitRepos.sshKeyId }).from(gitRepos),
  ]);

  const referencedIds = new Set<string>();
  for (const row of [...serverRefs, ...repoRefs]) {
    if (row.sshKeyId) referencedIds.add(row.sshKeyId);
  }

  const plan = planProvisionalSweep(candidates, referencedIds, now, maxAgeMs);

  if (plan.claimIds.length > 0) {
    await db
      .update(sshKeys)
      .set({ provisional: false })
      .where(inArray(sshKeys.id, plan.claimIds));
  }

  let deleted = 0;
  if (plan.deleteIds.length > 0) {
    // Re-check usage inside the DELETE itself: a server/repo saved between the
    // reads above and this statement must not lose its key (FK is ON DELETE SET NULL).
    const removed = await db
      .delete(sshKeys)
      .where(
        and(
          inArray(sshKeys.id, plan.deleteIds),
          eq(sshKeys.provisional, true),
          sql`${sshKeys.id} NOT IN (SELECT ssh_key_id FROM servers WHERE ssh_key_id IS NOT NULL)`,
          sql`${sshKeys.id} NOT IN (SELECT ssh_key_id FROM git_repos WHERE ssh_key_id IS NOT NULL)`
        )
      )
      .returning({ id: sshKeys.id });
    deleted = removed.length;
    if (deleted > 0) {
      console.log(`🧹 Removed ${deleted} unused provisional SSH key(s)`);
    }
  }

  return { claimed: plan.claimIds.length, deleted };
}

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/** Run the sweep at startup and then hourly (unref'd so it never holds the process). */
export function startProvisionalKeySweeper(
  intervalMs: number = SWEEP_INTERVAL_MS
): void {
  if (sweepTimer) return;

  const run = () => {
    void sweepProvisionalSshKeys().catch((error) => {
      console.error('Failed to sweep provisional SSH keys:', error);
    });
  };

  run();
  sweepTimer = setInterval(run, intervalMs);
  if (typeof sweepTimer === 'object' && 'unref' in sweepTimer) {
    (sweepTimer as NodeJS.Timeout).unref();
  }
}
