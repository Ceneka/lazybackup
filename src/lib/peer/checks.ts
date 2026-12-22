/**
 * `peer_checks` persistence helpers for Bro Space verification (Part D).
 *
 * A verify job creates one row per live object it wants the friend to inspect;
 * mailbox peers receive them on `/api/peers/agent/work` and answer through
 * `/api/peers/agent/check`. Pending checks are only served while their verify
 * run is `waiting`; cancelling or expiring the run drops its pending rows.
 */
import { db } from '@/lib/db';
import { peerChecks, verifyRuns } from '@/lib/db/schema';
import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { capLogOutput } from '@/lib/backup/log-cap';

export type PeerCheckRow = typeof peerChecks.$inferSelect;

export type PeerCheckWorkItem = {
  id: string;
  key: string;
  hash: boolean;
};

export type NewPeerCheck = {
  id: string;
  peerId: string;
  verifyRunId: string;
  objectKey: string;
  expectSize: number;
  expectSha256: string;
  hash: boolean;
};

export type PeerCheckResultInput = {
  exists: boolean;
  size?: number | null;
  sha256?: string | null;
  error?: string | null;
};

export const PEER_CHECK_WORK_LIMIT = 500;
export const PEER_CHECK_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
export const PEER_CHECK_EXPIRED_MESSAGE =
  "Your friend's app did not answer within 7 days; the check was cancelled.";

type CheckExecutor = Pick<typeof db, 'insert' | 'delete' | 'update' | 'select'>;

/** Pending checks for one peer, oldest first, only while the run waits. */
export async function listPendingPeerChecksForWork(
  peerId: string,
  limit: number = PEER_CHECK_WORK_LIMIT
): Promise<PeerCheckWorkItem[]> {
  const rows = await db
    .select({
      id: peerChecks.id,
      key: peerChecks.objectKey,
      hash: peerChecks.hash,
    })
    .from(peerChecks)
    .innerJoin(verifyRuns, eq(verifyRuns.id, peerChecks.verifyRunId))
    .where(
      and(
        eq(peerChecks.peerId, peerId),
        eq(peerChecks.status, 'pending'),
        eq(verifyRuns.status, 'waiting')
      )
    )
    .orderBy(asc(peerChecks.createdAt), asc(sql`"peer_checks".rowid`))
    .limit(Math.max(1, Math.min(limit, PEER_CHECK_WORK_LIMIT)));
  return rows.map((row) => ({
    id: row.id,
    key: row.key,
    hash: row.hash === true,
  }));
}

/** Insert checks (batched so a large verify never exceeds SQLite bind limits). */
export async function insertPeerChecks(
  rows: readonly NewPeerCheck[],
  executor: CheckExecutor = db
): Promise<void> {
  const BATCH = 100;
  for (let offset = 0; offset < rows.length; offset += BATCH) {
    const batch = rows.slice(offset, offset + BATCH);
    if (batch.length > 0) await executor.insert(peerChecks).values(batch);
  }
}

/** Load checks of one peer by id. Ids of other peers are never returned. */
export async function loadPeerChecksForPeer(
  peerId: string,
  ids: readonly string[]
): Promise<PeerCheckRow[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const rows: PeerCheckRow[] = [];
  const BATCH = 400;
  for (let offset = 0; offset < unique.length; offset += BATCH) {
    const batch = unique.slice(offset, offset + BATCH);
    const part = await db
      .select()
      .from(peerChecks)
      .where(and(eq(peerChecks.peerId, peerId), inArray(peerChecks.id, batch)));
    rows.push(...part);
  }
  return rows;
}

/** Record one result only while the row is still pending (idempotent resends). */
export async function completePeerCheck(
  id: string,
  result: PeerCheckResultInput
): Promise<boolean> {
  const updated = await db
    .update(peerChecks)
    .set({
      status: 'done',
      exists: result.exists,
      size: result.size ?? null,
      sha256: result.sha256 ?? null,
      error: result.error ?? null,
      updatedAt: new Date(),
    })
    .where(and(eq(peerChecks.id, id), eq(peerChecks.status, 'pending')))
    .returning({ id: peerChecks.id });
  return updated.length > 0;
}

export async function countPendingPeerChecks(
  verifyRunIds: readonly string[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(verifyRunIds)];
  if (unique.length === 0) return out;
  const rows = await db
    .select({
      verifyRunId: peerChecks.verifyRunId,
      pending: sql<number>`count(*)`,
    })
    .from(peerChecks)
    .where(
      and(
        inArray(peerChecks.verifyRunId, unique),
        eq(peerChecks.status, 'pending')
      )
    )
    .groupBy(peerChecks.verifyRunId);
  for (const row of rows) {
    out.set(row.verifyRunId, Number(row.pending));
  }
  return out;
}

export async function loadPeerChecksForRun(
  verifyRunId: string
): Promise<PeerCheckRow[]> {
  return db
    .select()
    .from(peerChecks)
    .where(eq(peerChecks.verifyRunId, verifyRunId))
    .orderBy(asc(peerChecks.createdAt), asc(sql`"peer_checks".rowid`));
}

/** Drop a finished run's checks: the outcome lives in the run's own result. */
export async function deletePeerChecksForRun(
  verifyRunId: string,
  executor: CheckExecutor = db
): Promise<number> {
  const deleted = await executor
    .delete(peerChecks)
    .where(eq(peerChecks.verifyRunId, verifyRunId))
    .returning({ id: peerChecks.id });
  return deleted.length;
}

/**
 * Waiting runs whose checks were all answered but never evaluated (restart or
 * error right after the last answer). The friend will not resend them, so the
 * sync pass has to pick them up.
 */
export async function listAnsweredWaitingRunIds(): Promise<string[]> {
  const waiting = await db
    .select({ id: verifyRuns.id })
    .from(verifyRuns)
    .where(eq(verifyRuns.status, 'waiting'));
  const pending = await countPendingPeerChecks(waiting.map((row) => row.id));
  return waiting.map((row) => row.id).filter((id) => !pending.get(id));
}

/** Cancel a waiting verify: finish it and drop pending checks atomically. */
export async function cancelWaitingPeerVerify(verifyRunId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(verifyRuns)
      .set({
        status: 'failed',
        endTime: new Date(),
        errorMessage: 'Cancelled by user',
      })
      .where(
        and(eq(verifyRuns.id, verifyRunId), eq(verifyRuns.status, 'waiting'))
      )
      .returning({ id: verifyRuns.id });
    if (updated.length === 0) return false;
    await deletePeerChecksForRun(verifyRunId, tx);
    return true;
  });
}

/**
 * Expire `waiting` peer verifications older than seven days. The friend being
 * offline is a soft state, so this finishes the row failed without a webhook.
 */
export async function expireWaitingPeerChecks(options?: {
  now?: Date;
  maxAgeMs?: number;
}): Promise<number> {
  const now = options?.now ?? new Date();
  const maxAgeMs = options?.maxAgeMs ?? PEER_CHECK_EXPIRY_MS;
  const cutoff = new Date(now.getTime() - maxAgeMs);
  const stale = await db
    .select({ id: verifyRuns.id, logOutput: verifyRuns.logOutput })
    .from(verifyRuns)
    .where(
      and(eq(verifyRuns.status, 'waiting'), lt(verifyRuns.startTime, cutoff))
    );
  let expired = 0;
  for (const row of stale) {
    const line = `\n${PEER_CHECK_EXPIRED_MESSAGE}`;
    const finished = await db.transaction(async (tx) => {
      const updated = await tx
        .update(verifyRuns)
        .set({
          status: 'failed',
          endTime: now,
          errorMessage: PEER_CHECK_EXPIRED_MESSAGE,
          result: null,
          logOutput: capLogOutput(`${row.logOutput ?? ''}${line}`) ?? null,
        })
        .where(
          and(eq(verifyRuns.id, row.id), eq(verifyRuns.status, 'waiting'))
        )
        .returning({ id: verifyRuns.id });
      if (updated.length === 0) return false;
      await deletePeerChecksForRun(row.id, tx);
      return true;
    });
    if (finished) expired += 1;
  }
  return expired;
}
