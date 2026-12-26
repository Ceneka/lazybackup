import type { Database } from 'bun:sqlite';
import type { BroConfig } from '../config';
import { isOwnError, OwnError } from './errors';
import type { HostStore } from './host-store';
import { deleteVersionRow, getVersion, listVersions, updateFolder, updateVersion } from './catalog';
import { newestFullVersionId } from './source-guard';
import { recipientFor, readDecryptIdentities, readPrimaryIdentity } from './identity';

/** Everything a backup or restore needs. Built once per process by the service. */
export type OwnRuntime = {
  db: Database;
  getCfg: () => BroConfig;
  saveCfg: (cfg: BroConfig) => void;
  store: HostStore;
  spoolDir: string;
  partBytes: number;
  now: () => Date;
  /** True while a queued or running job (for example a restore) uses this version. */
  versionInUse?: (versionId: string) => boolean;
};

/** The folder and host paths that a backup or restore must never touch. */
export function protectedPaths(cfg: BroConfig): string[] {
  return [cfg.dataDir, cfg.shareDir].filter(Boolean);
}

export function isConnected(cfg: BroConfig): boolean {
  return Boolean(cfg.hostBaseUrl && cfg.outboundToken);
}

export function requireConnected(cfg: BroConfig): void {
  if (!isConnected(cfg)) {
    throw new OwnError('not_connected', "Connect to your friend's LazyBackup first.");
  }
}

/** True once a usable local key exists (identity file present). */
export function hasLocalVersions(db: Database): boolean {
  const row = db.query(`SELECT COUNT(*) AS n FROM own_versions`).get() as { n: number };
  return Number(row.n) > 0;
}

/**
 * The secret and recipient to encrypt or decrypt with. Never generates a key
 * here: a missing key is an error, because a silently new key would strand
 * every backup made with the old one.
 */
export async function requireKey(rt: OwnRuntime): Promise<{ secret: string; recipient: string }> {
  const secret = readPrimaryIdentity(rt.getCfg().dataDir);
  if (!secret) {
    throw new OwnError(
      'key_missing',
      'Your LazyBro key is missing. Import the key file or the key text you saved, then try again.'
    );
  }
  const recipient = await recipientFor(secret);
  const cfg = rt.getCfg();
  if (cfg.ageRecipient !== recipient) {
    cfg.ageRecipient = recipient;
    rt.saveCfg(cfg);
  }
  return { secret, recipient };
}

/** Identities that can decrypt any backup this install made (current and retired). */
export function decryptIdentities(rt: OwnRuntime): string[] {
  const identities = readDecryptIdentities(rt.getCfg().dataDir);
  if (identities.length === 0) {
    throw new OwnError(
      'key_missing',
      'Your LazyBro key is missing. Import the key file or the key text you saved, then try again.'
    );
  }
  return identities;
}

/**
 * Delete a version: mark it, remove it on the host (manifest first), then drop
 * the local rows. A failed host delete leaves the row in "deleting" so the
 * next run finishes the job.
 */
export async function removeVersion(rt: OwnRuntime, folderId: string, versionId: string): Promise<void> {
  if (getVersion(rt.db, versionId)) {
    updateVersion(rt.db, versionId, { status: 'deleting' });
  }
  await rt.store.removeVersion(folderId, versionId);
  deleteVersionRow(rt.db, versionId);
}

export function recordFolderRun(
  rt: OwnRuntime,
  folderId: string,
  outcome: { error: string | null; code?: string | null; warning?: string | null }
): void {
  updateFolder(rt.db, folderId, {
    last_run_at: rt.now().toISOString(),
    last_error: outcome.error,
    last_error_code: outcome.code ?? null,
    last_warning: outcome.warning ?? null,
  });
}

/**
 * Remove complete versions beyond the newest `keep`, oldest first. A version a
 * queued or running job uses is skipped (it goes on a later run), and so is the
 * newest version that could read the whole folder. Failures are warnings: they
 * never stop the caller.
 */
export async function pruneComplete(
  rt: OwnRuntime,
  folderId: string,
  keep: number,
  warn: (message: string) => void
): Promise<void> {
  const complete = listVersions(rt.db, folderId).filter((row) => row.status === 'complete');
  const fullVersionId = newestFullVersionId(complete);
  for (const row of complete.slice(Math.max(1, keep))) {
    if (row.id === fullVersionId) continue;
    if (rt.versionInUse?.(row.id)) continue;
    try {
      await removeVersion(rt, folderId, row.id);
    } catch (error) {
      warn(
        `Could not remove an old version yet (${isOwnError(error) ? error.message : 'unknown error'}). It will be retried on the next backup.`
      );
    }
  }
}

/** Keep the newest `keep` complete versions; older ones go. Failures are warnings. */
export async function applyRetention(
  rt: OwnRuntime,
  folderId: string,
  keep: number,
  warn: (message: string) => void
): Promise<void> {
  await pruneComplete(rt, folderId, keep, warn);
}

/**
 * Remove failed and half-deleted versions left by earlier runs. One row that
 * cannot be removed yet is a warning; the rest still get their turn.
 */
export async function cleanupLeftovers(
  rt: OwnRuntime,
  folderId: string,
  warn: (message: string) => void = () => {}
): Promise<void> {
  for (const row of listVersions(rt.db, folderId)) {
    if (row.status !== 'failed' && row.status !== 'deleting') continue;
    try {
      await removeVersion(rt, folderId, row.id);
    } catch (error) {
      warn(
        `Could not clean up an unfinished backup yet (${isOwnError(error) ? error.message : 'unknown error'}). It will be retried on the next backup.`
      );
    }
  }
}
