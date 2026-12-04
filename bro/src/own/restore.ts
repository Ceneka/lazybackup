import { createHash } from 'crypto';
import { once } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import zlib from 'zlib';
import * as tar from 'tar';
import { assertDiskRoom } from '../disk';
import { errorMessage, OwnError } from './errors';
import { getFolder, getVersion } from './catalog';
import { decryptIdentities, protectedPaths, requireConnected, type OwnRuntime } from './runtime';
import { manifestKey } from './layout';
import { openBytes, openFileStream, removeFile } from './age';
import { parseManifest, type Manifest } from './manifest';
import { isInside, normalizeAbsolutePath, resolveReal } from './paths';
import { relativeEntryPath, symlinkStaysInside } from './pack';
import type { JobContext } from './jobs';

const MANIFEST_LIMIT_BYTES = 8 * 1024 * 1024;

/**
 * Where a restore may write. Absolute, outside LazyBro's own data, and either
 * new or an existing empty folder. Anything else is refused before any
 * download starts.
 */
export async function checkRestoreTarget(input: unknown, protectedPathList: string[]): Promise<string> {
  const resolved = normalizeAbsolutePath(input, 'a folder to restore into');
  const real = await resolveReal(resolved);
  for (const protectedPath of protectedPathList) {
    const guarded = await resolveReal(protectedPath);
    if (isInside(real, guarded) || isInside(guarded, real)) {
      throw new OwnError('invalid', "Choose a folder outside LazyBro's own data.");
    }
  }
  let stat: fsSync.Stats | null = null;
  try {
    stat = await fs.stat(resolved);
  } catch {
    stat = null;
  }
  if (stat) {
    if (!stat.isDirectory()) throw new OwnError('invalid', 'That path is a file, not a folder.');
    const entries = await fs.readdir(resolved);
    if (entries.length > 0) {
      throw new OwnError('target_not_empty', 'That folder is not empty. Choose a new or empty folder.');
    }
  }
  return resolved;
}

/** Reject entries that could write outside the destination or create devices. */
export function unsafeEntryReason(entryPath: string, entry: { type?: string; linkpath?: string | null }): string | null {
  const pathProblem = unsafePath(entryPath);
  if (pathProblem) return `${pathProblem}: ${entryPath}`;
  const type = entry.type ?? '';
  if (type === 'Link') {
    const linkProblem = unsafePath(entry.linkpath ?? '');
    if (linkProblem) return `hard link ${linkProblem}: ${entryPath}`;
  }
  if (type === 'SymbolicLink') {
    if (!symlinkStaysInside(relativeEntryPath(entryPath), entry.linkpath ?? '')) {
      return `link points outside the folder: ${entryPath}`;
    }
  }
  if (type === 'BlockDevice' || type === 'CharacterDevice' || type === 'FIFOFile') {
    return `device or pipe: ${entryPath}`;
  }
  return null;
}

function unsafePath(value: string): string | null {
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) {
    return 'absolute path';
  }
  if (value.replace(/\\/g, '/').split('/').includes('..')) return 'parent-folder path';
  return null;
}

/** Fetch and decrypt the manifest for one version, validated against its ids. */
export async function fetchManifest(
  rt: OwnRuntime,
  folderId: string,
  versionId: string,
  identities: string[]
): Promise<Manifest> {
  const sealed = await rt.store.getBytes(manifestKey(folderId, versionId), MANIFEST_LIMIT_BYTES);
  const plain = await openBytes(identities, sealed);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new OwnError('damaged', "This backup's index is damaged. Try an older version.");
  }
  return parseManifest(json, { folderId, versionId });
}

/**
 * Restore one version into `targetInput`. Parts stream through decrypt, gunzip
 * and tar extraction one at a time, so the whole archive is never on disk.
 * Extraction goes to a sibling partial folder that is renamed into place only
 * after the stream's size and digest both match the manifest.
 */
export async function runRestore(
  rt: OwnRuntime,
  versionId: string,
  targetInput: unknown,
  ctx: JobContext
): Promise<void> {
  const cfg = rt.getCfg();
  const row = getVersion(rt.db, versionId);
  if (!row) throw new OwnError('not_found', 'That backup version was not found.');
  if (row.status !== 'complete') {
    throw new OwnError('conflict', 'Only complete backups can be restored.');
  }
  const folder = getFolder(rt.db, row.folder_id);
  if (!folder) throw new OwnError('not_found', 'That folder was removed.');
  requireConnected(cfg);
  const identities = decryptIdentities(rt);
  const target = await checkRestoreTarget(targetInput, protectedPaths(cfg));
  ctx.setVersion(versionId);

  const manifest = await fetchManifest(rt, folder.id, versionId, identities);
  ctx.progress({ phase: 'Preparing', bytesTotal: manifest.plainBytes, bytesDone: 0 });

  await fs.mkdir(path.dirname(target), { recursive: true });
  const partial = `${target}.lazybro-partial-${ctx.job.jobId}`;
  await fs.mkdir(partial, { mode: 0o755 });
  try {
    await extractParts(rt, manifest, identities, partial, ctx);
    try {
      const existing = await fs.stat(target);
      if (existing.isDirectory()) await fs.rmdir(target);
    } catch {
      /* target absent */
    }
    await fs.rename(partial, target);
    ctx.progress({ phase: 'Restored', bytesDone: manifest.plainBytes, bytesTotal: manifest.plainBytes });
  } catch (error) {
    await fs.rm(partial, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function extractParts(
  rt: OwnRuntime,
  manifest: Manifest,
  identities: string[],
  dest: string,
  ctx: JobContext
): Promise<void> {
  const hash = createHash('sha256');
  const violations: string[] = [];
  let bytes = 0;

  const extractor = tar.x({
    cwd: dest,
    strict: true,
    preservePaths: false,
    // On the extract path node-tar passes a ReadEntry; the Stats arm is never used here.
    filter: (entryPath: string, entry: fsSync.Stats | tar.ReadEntry) => {
      const reason = unsafeEntryReason(entryPath, entry as tar.ReadEntry);
      if (reason) {
        violations.push(reason);
        return false;
      }
      return true;
    },
    onwarn: (_code: string, message: string) => ctx.warn(`Restore note: ${message}`),
  });
  const gunzip = zlib.createGunzip();
  gunzip.pipe(extractor);

  const extracted = new Promise<void>((resolve, reject) => {
    extractor.once('close', () => resolve());
    extractor.once('error', reject);
  });
  const broken = new Promise<never>((_, reject) => {
    extractor.once('error', reject);
    gunzip.once('error', reject);
  });
  extracted.catch(() => {});
  broken.catch(() => {});

  try {
    for (const part of manifest.parts) {
      const cipherPath = path.join(rt.spoolDir, `restore-${manifest.versionId}-${part.n}.age`);
      await assertDiskRoom({ dir: rt.spoolDir, neededBytes: part.plainBytes + part.cipherBytes });
      ctx.progress({ phase: `Downloading part ${part.n} of ${manifest.parts.length}` });
      await rt.store.getToFile({
        key: part.key,
        destPath: cipherPath,
        size: part.cipherBytes,
        sha256: part.sha256,
      });
      try {
        ctx.progress({ phase: `Restoring part ${part.n} of ${manifest.parts.length}` });
        const plain = await openFileStream(identities, cipherPath);
        for await (const chunk of plain) {
          const buffer = Buffer.from(chunk);
          hash.update(buffer);
          bytes += buffer.byteLength;
          ctx.progress({ bytesDone: bytes });
          if (!gunzip.write(buffer)) {
            await Promise.race([once(gunzip, 'drain'), broken]);
          }
        }
      } finally {
        await removeFile(cipherPath);
      }
      if (violations.length > 0) break;
    }
    gunzip.end();
    await Promise.race([extracted, broken]);
  } catch (error) {
    throw error instanceof OwnError ? error : new OwnError('damaged', errorMessage(error, 'The restore failed'));
  }

  if (violations.length > 0) {
    throw new OwnError(
      'damaged',
      `This backup contains unsafe entries, so the restore was stopped (${violations[0]}).`
    );
  }
  if (bytes !== manifest.plainBytes || hash.digest('hex') !== manifest.tarSha256) {
    throw new OwnError('damaged', "This backup didn't pass its checksum. Try an older version.");
  }
}
