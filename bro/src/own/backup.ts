import { createHash } from 'crypto';
import path from 'path';
import { assertDiskRoom } from '../disk';
import type { JobContext } from './jobs';
import { errorMessage, isOwnError, OwnError } from './errors';
import { getFolder, insertPart, insertVersion, listVersions, updateVersion } from './catalog';
import { checkSourceFolder } from './paths';
import { manifestKey, newVersionId, partKey } from './layout';
import { buildManifest, type ManifestPart } from './manifest';
import { packFolder } from './pack';
import {
  emptyRunNeedsConsent,
  emptySourceError,
  firstFileState,
  unreadableNote,
  unreadableSourceError,
} from './source-guard';
import { removeFile, sealBytes, sealFile } from './age';
import type { StoreInfo } from './host-store';
import {
  applyRetention,
  cleanupLeftovers,
  protectedPaths,
  pruneComplete,
  recordFolderRun,
  removeVersion,
  requireConnected,
  requireKey,
  type OwnRuntime,
} from './runtime';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** True when the host refused an upload because the friend's space is used up. */
export function isQuotaRefusal(error: unknown): boolean {
  return error instanceof OwnError && error.code === 'rejected' && /quota/i.test(error.message);
}

/** Bytes this install may still add on the host, or null when the host reports no limit. */
export function hostRoomBytes(info: StoreInfo): number | null {
  const limits = [info.quotaBytes, info.storeLimitBytes].filter(
    (value): value is number => typeof value === 'number' && value > 0
  );
  if (limits.length === 0) return null;
  return Math.min(...limits) - info.usedBytes;
}

/** Fresh host numbers for the status page; null when the host cannot be asked right now. */
async function readHostRoom(rt: OwnRuntime): Promise<number | null> {
  let info: StoreInfo;
  try {
    info = await rt.store.info();
  } catch {
    return null;
  }
  const cfg = rt.getCfg();
  if (
    cfg.hostStoredBytes !== info.usedBytes ||
    cfg.quotaBytes !== info.quotaBytes ||
    cfg.hostStoreLimitBytes !== info.storeLimitBytes
  ) {
    cfg.hostStoredBytes = info.usedBytes;
    if (info.quotaBytes > 0) cfg.quotaBytes = info.quotaBytes;
    cfg.hostStoreLimitBytes = info.storeLimitBytes;
    rt.saveCfg(cfg);
  }
  return hostRoomBytes(info);
}

/**
 * Before a new version uploads: when the folder already keeps `keep` versions and
 * the host has no room for another one of the same size, drop the oldest down to
 * keep-1 first. The newest complete version is never removed. Without this a small
 * quota makes every later run fail the same way.
 */
async function makeRoomBeforeUpload(
  rt: OwnRuntime,
  folderId: string,
  keep: number,
  ctx: JobContext
): Promise<void> {
  const complete = listVersions(rt.db, folderId).filter((row) => row.status === 'complete');
  if (complete.length < keep) return;
  const estimate = complete[0]?.cipher_bytes ?? 0;
  const room = await readHostRoom(rt);
  if (room === null || room >= estimate) return;
  ctx.progress({ phase: 'Making room on your friend’s LazyBackup' });
  await pruneComplete(rt, folderId, Math.max(1, keep - 1), ctx.warn);
}

/**
 * One backup run for a folder. Packs the folder into parts, encrypts and
 * uploads each one, and writes the manifest last. Only a version with a manifest
 * exists for restore. A run that fails leaves a "failed" version that the next
 * run removes.
 *
 * A folder that suddenly has no files fails the run before anything on the host
 * changes, unless `acceptEmpty` says the owner emptied it on purpose.
 */
export async function runBackup(
  rt: OwnRuntime,
  folderId: string,
  ctx: JobContext,
  options: { acceptEmpty?: boolean } = {}
): Promise<void> {
  const cfg = rt.getCfg();
  const folder = getFolder(rt.db, folderId);
  if (!folder) throw new OwnError('not_found', 'That folder was removed.');
  requireConnected(cfg);
  if (!cfg.keyBackupConfirmedAt) {
    throw new OwnError('key_backup_required', 'Save a copy of your LazyBro key before the first backup.');
  }
  const { recipient } = await requireKey(rt);
  const keep = (): number => getFolder(rt.db, folderId)?.keep_versions ?? folder.keep_versions;

  try {
    const source = await checkSourceFolder(folder.source_path, protectedPaths(cfg));
    const emptyRefused = !options.acceptEmpty && emptyRunNeedsConsent(listVersions(rt.db, folderId));
    const state = await firstFileState(source.path);
    if (state === 'unreadable') throw unreadableSourceError(source.path);
    if (state === 'empty' && emptyRefused) throw emptySourceError(source.path);
    const target = { source: source.path, recipient, emptyRefused };
    await cleanupLeftovers(rt, folderId, ctx.warn);
    await makeRoomBeforeUpload(rt, folderId, keep(), ctx);

    let result: UploadResult;
    const first: AttemptState = { versionId: null };
    try {
      result = await uploadVersion(rt, folderId, target, ctx, first);
    } catch (error) {
      if (!isQuotaRefusal(error)) throw error;
      // The host is full: drop the partial version, free room down to keep-1, retry once.
      ctx.warn('Your friend’s LazyBackup is full. Removing an older backup and trying again.');
      if (first.versionId) {
        await removeVersion(rt, folderId, first.versionId).catch((cleanupError) =>
          ctx.warn(`Could not remove the unfinished copy yet (${errorMessage(cleanupError)}).`)
        );
      }
      await pruneComplete(rt, folderId, Math.max(1, keep() - 1), ctx.warn);
      result = await uploadVersion(rt, folderId, target, ctx, { versionId: null });
    }

    ctx.progress({ phase: 'Cleaning up old versions' });
    await applyRetention(rt, folderId, keep(), ctx.warn);
    recordFolderRun(rt, folderId, {
      error: null,
      warning: result.unreadableCount > 0 ? unreadableNote(result.unreadableCount) : null,
    });
    ctx.progress({ phase: 'Saved', bytesDone: result.plainBytes, bytesTotal: result.plainBytes });
  } catch (error) {
    recordFolderRun(rt, folderId, {
      error: errorMessage(error, 'The backup failed'),
      code: isOwnError(error) ? error.code : null,
    });
    throw error;
  }
}

type AttemptState = { versionId: string | null };
type UploadResult = { versionId: string; plainBytes: number; unreadableCount: number };

/**
 * Pack, encrypt and upload one version, then write its manifest. A failure marks
 * the version failed and rethrows; `attempt.versionId` names the version so the
 * caller can remove what was already uploaded.
 */
async function uploadVersion(
  rt: OwnRuntime,
  folderId: string,
  target: { source: string; recipient: string; emptyRefused: boolean },
  ctx: JobContext,
  attempt: AttemptState
): Promise<UploadResult> {
  const cfg = rt.getCfg();
  const folder = getFolder(rt.db, folderId);
  if (!folder) throw new OwnError('not_found', 'That folder was removed.');
  const now = rt.now();
  const id = newVersionId(now);
  attempt.versionId = id;
  insertVersion(rt.db, {
    id,
    folder_id: folderId,
    status: 'running',
    started_at: now.toISOString(),
    finished_at: null,
    plain_bytes: null,
    cipher_bytes: null,
    part_count: 0,
    tar_sha256: null,
    error: null,
  });
  ctx.setVersion(id);

  try {
    const parts: ManifestPart[] = [];
    let cipherTotal = 0;
    const packed = await packFolder({
      root: target.source,
      partBytes: rt.partBytes,
      spoolDir: rt.spoolDir,
      spoolPrefix: id,
      onProgress: (bytes) => ctx.progress({ phase: 'Packing', bytesDone: bytes }),
      onSkip: (rel, reason) => ctx.warn(`Skipped ${rel}: ${reason}`),
      onPart: async (part) => {
        await assertDiskRoom({ dir: rt.spoolDir, neededBytes: part.plainBytes * 2 });
        const cipherPath = path.join(rt.spoolDir, `${id}-${part.n}.age`);
        try {
          ctx.progress({ phase: `Encrypting part ${part.n}` });
          const sealed = await sealFile(target.recipient, part.plainPath, cipherPath, part.plainBytes);
          ctx.progress({ phase: `Uploading part ${part.n}` });
          const key = partKey(folderId, id, part.n);
          await rt.store.put({
            key,
            body: { path: cipherPath },
            size: sealed.bytes,
            sha256: sealed.sha256,
            createOnly: true,
          });
          insertPart(rt.db, {
            version_id: id,
            n: part.n,
            key,
            plain_bytes: part.plainBytes,
            cipher_bytes: sealed.bytes,
            sha256_cipher: sealed.sha256,
            uploaded_at: rt.now().toISOString(),
          });
          parts.push({
            n: part.n,
            key,
            plainBytes: part.plainBytes,
            cipherBytes: sealed.bytes,
            sha256: sealed.sha256,
          });
          cipherTotal += sealed.bytes;
          updateVersion(rt.db, id, { part_count: parts.length });
        } finally {
          await removeFile(cipherPath);
        }
      },
    });
    // Notes the packer returns (skipped entries) reach the job log like the live ones.
    const extra = (packed as { warnings?: unknown }).warnings;
    if (Array.isArray(extra)) for (const note of extra) ctx.warn(String(note));

    // The check before the run can pass and the folder still go away (or turn out
    // unreadable) while it is packed. No manifest: the copy never counts as a version.
    if (packed.fileCount === 0) {
      if (packed.unreadableCount > 0) throw unreadableSourceError(target.source);
      if (target.emptyRefused) throw emptySourceError(target.source);
    }

    if (packed.partCount !== parts.length) {
      throw new OwnError('failed', 'A part was not uploaded. Try the backup again.');
    }

    const manifest = buildManifest({
      clientId: cfg.clientId,
      folderId,
      versionId: id,
      label: folder.label,
      sourcePath: target.source,
      createdAt: now.toISOString(),
      plainBytes: packed.plainBytes,
      tarSha256: packed.tarSha256,
      tarBytes: packed.tarBytes,
      parts,
    });
    ctx.progress({ phase: 'Saving index' });
    const manifestBytes = await sealBytes(target.recipient, new TextEncoder().encode(JSON.stringify(manifest)));
    await rt.store.put({
      key: manifestKey(folderId, id),
      body: { bytes: manifestBytes },
      size: manifestBytes.byteLength,
      sha256: sha256Hex(manifestBytes),
      createOnly: true,
    });
    cipherTotal += manifestBytes.byteLength;

    updateVersion(rt.db, id, {
      status: 'complete',
      finished_at: rt.now().toISOString(),
      plain_bytes: packed.plainBytes,
      cipher_bytes: cipherTotal,
      part_count: parts.length,
      tar_sha256: packed.tarSha256,
      file_count: packed.fileCount,
      unreadable_count: packed.unreadableCount,
      error: null,
    });
    return { versionId: id, plainBytes: packed.plainBytes, unreadableCount: packed.unreadableCount };
  } catch (error) {
    updateVersion(rt.db, id, {
      status: 'failed',
      finished_at: rt.now().toISOString(),
      error: errorMessage(error, 'The backup failed'),
    });
    throw error;
  }
}

