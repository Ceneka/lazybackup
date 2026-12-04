import { createHash } from 'crypto';
import path from 'path';
import { assertDiskRoom } from '../disk';
import type { JobContext } from './jobs';
import { errorMessage, OwnError } from './errors';
import { getFolder, insertPart, insertVersion, updateVersion } from './catalog';
import { checkSourceFolder } from './paths';
import { manifestKey, newVersionId, partKey } from './layout';
import { buildManifest, type ManifestPart } from './manifest';
import { packFolder } from './pack';
import { removeFile, sealBytes, sealFile } from './age';
import {
  applyRetention,
  cleanupLeftovers,
  protectedPaths,
  recordFolderRun,
  requireConnected,
  requireKey,
  type OwnRuntime,
} from './runtime';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * One backup run for a folder. Packs the folder into parts, encrypts and
 * uploads each one, and writes the manifest last. Only a version with a manifest
 * exists for restore. A run that fails leaves a "failed" version that the next
 * run removes.
 */
export async function runBackup(rt: OwnRuntime, folderId: string, ctx: JobContext): Promise<void> {
  const cfg = rt.getCfg();
  const folder = getFolder(rt.db, folderId);
  if (!folder) throw new OwnError('not_found', 'That folder was removed.');
  requireConnected(cfg);
  if (!cfg.keyBackupConfirmedAt) {
    throw new OwnError(
      'key_backup_required',
      'Save a copy of your LazyBro key before the first backup.'
    );
  }
  const { recipient } = await requireKey(rt);

  let versionId: string | null = null;
  try {
    const source = await checkSourceFolder(folder.source_path, protectedPaths(cfg));
    await cleanupLeftovers(rt, folderId);

    const now = rt.now();
    const id = newVersionId(now);
    versionId = id;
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

    const parts: ManifestPart[] = [];
    let cipherTotal = 0;
    const packed = await packFolder({
      root: source.path,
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
          const sealed = await sealFile(recipient, part.plainPath, cipherPath, part.plainBytes);
          ctx.progress({ phase: `Uploading part ${part.n}` });
          const key = partKey(folderId, id, part.n);
          await rt.store.put({
            key,
            body: { path: cipherPath },
            size: sealed.bytes,
            sha256: sealed.sha256,
            createOnly: true,
          });
          const uploadedAt = rt.now().toISOString();
          insertPart(rt.db, {
            version_id: id,
            n: part.n,
            key,
            plain_bytes: part.plainBytes,
            cipher_bytes: sealed.bytes,
            sha256_cipher: sealed.sha256,
            uploaded_at: uploadedAt,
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

    if (packed.partCount !== parts.length) {
      throw new OwnError('failed', 'A part was not uploaded. Try the backup again.');
    }

    const manifest = buildManifest({
      clientId: cfg.clientId,
      folderId,
      versionId: id,
      label: folder.label,
      sourcePath: source.path,
      createdAt: now.toISOString(),
      plainBytes: packed.plainBytes,
      tarSha256: packed.tarSha256,
      parts,
    });
    ctx.progress({ phase: 'Saving index' });
    const manifestBytes = await sealBytes(
      recipient,
      new TextEncoder().encode(JSON.stringify(manifest))
    );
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
      error: null,
    });

    ctx.progress({ phase: 'Cleaning up old versions' });
    const current = getFolder(rt.db, folderId);
    await applyRetention(rt, folderId, current?.keep_versions ?? folder.keep_versions, ctx.warn);
    recordFolderRun(rt, folderId, null);
    ctx.progress({ phase: 'Saved', bytesDone: packed.plainBytes, bytesTotal: packed.plainBytes });
  } catch (error) {
    const message = errorMessage(error, 'The backup failed');
    if (versionId) {
      updateVersion(rt.db, versionId, {
        status: 'failed',
        finished_at: rt.now().toISOString(),
        error: message,
      });
    }
    recordFolderRun(rt, folderId, message);
    throw error;
  }
}
