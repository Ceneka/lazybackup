/**
 * Local per-backup catalog for incremental deduplicated path backups.
 *
 * Stored on the LazyBackup host like the Git mirror cache:
 *   `<instanceDataDir>/cache/dedup-catalog/<configId>.json.gz`
 *
 * The catalog remembers, for every regular file in the last successful run,
 * the source metadata that produced its tar header plus the chunk refs that
 * were landed. A file is reused without fetching only when every metadata field
 * still matches and every chunk id is present in the destination store. The
 * catalog is bound to the chunker algorithm, archive root name, destination
 * (kind + endpoint id + normalized path) and chunk-key fingerprint; any change
 * resets it (full fetch). Writes are atomic (temp + rename, 0600) and only
 * happen after the manifest was written successfully.
 */
import { createHash, randomBytes } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { z } from 'zod';
import { expandLocalPath, instanceDataDir } from '@/lib/backup/local-paths';
import { CHUNKER_TAR_MEMBER_V1 } from './chunker';

export const DEDUP_CATALOG_VERSION = 1 as const;
export const DEDUP_CATALOG_ALGORITHM = CHUNKER_TAR_MEMBER_V1.algorithm;
export const MAX_DEDUP_CATALOG_BYTES = 256 * 1024 * 1024; // 256 MiB (JSON / gzip)

const HEX64_RE = /^[0-9a-f]{64}$/;

const chunkRefSchema = z.strictObject({
  id: z.string().regex(HEX64_RE, 'Expected a lowercase 64-character hex id'),
  rawSize: z
    .number()
    .int()
    .min(1)
    .max(CHUNKER_TAR_MEMBER_V1.max),
  plainSha256: z.string().regex(HEX64_RE, 'Expected a lowercase 64-character hex sha256'),
});

const catalogFileSchema = z.strictObject({
  size: z.number().int().nonnegative(),
  mtime: z.string(),
  ctime: z.string(),
  ino: z.string(),
  mode: z.number().int().nonnegative(),
  uid: z.number().int().nonnegative(),
  gid: z.number().int().nonnegative(),
  uname: z.string(),
  gname: z.string(),
  chunks: z.array(chunkRefSchema).min(1),
});

export const dedupCatalogSchema = z.strictObject({
  version: z.literal(DEDUP_CATALOG_VERSION),
  algorithm: z.literal(DEDUP_CATALOG_ALGORITHM),
  rootName: z.string().min(1),
  destinationKey: z.string().min(1),
  keyFingerprint: z.string().min(1),
  files: z.record(z.string(), catalogFileSchema),
});

export type DedupCatalogChunkRef = z.infer<typeof chunkRefSchema>;
export type DedupCatalogFileEntry = z.infer<typeof catalogFileSchema>;
export type DedupCatalog = z.infer<typeof dedupCatalogSchema>;

export type DedupCatalogLocationOptions = {
  /** Override the catalog directory (`null` disables the catalog). Tests use this. */
  catalogDir?: string | null;
};

export type DedupCatalogReadResult =
  | { catalog: DedupCatalog; status: 'ok' }
  | { catalog: null; status: 'missing' | 'disabled'; reason?: string }
  | { catalog: null; status: 'corrupt'; reason: string };

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertCatalogConfigId(configId: string): string {
  if (
    typeof configId !== 'string' ||
    !configId ||
    configId === '.' ||
    configId === '..' ||
    /[\0/\\]/.test(configId)
  ) {
    throw new Error(`Invalid backup config id for dedup catalog: ${JSON.stringify(configId)}`);
  }
  return configId;
}

/** `<instanceDataDir>/cache/dedup-catalog`, or null when there is no file DB/data dir. */
export function dedupCatalogRootFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  void env;
  const dataDir = instanceDataDir();
  return dataDir ? path.join(dataDir, 'cache', 'dedup-catalog') : null;
}

export function resolveDedupCatalogPath(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): string | null {
  const id = assertCatalogConfigId(configId);
  let root: string | null;
  if (options.catalogDir !== undefined) {
    root = options.catalogDir === null ? null : expandLocalPath(options.catalogDir);
  } else {
    root = dedupCatalogRootFromEnv();
  }
  if (!root) return null;
  return path.join(root, `${id}.json.gz`);
}

/** Chunk-key fingerprint for the catalog: sha256 of the HMAC key, or `plain`. */
export function keyFingerprintForChunkKey(chunkKey: Buffer | null): string {
  if (!chunkKey) return 'plain';
  return createHash('sha256').update(chunkKey).digest('hex');
}

export function emptyDedupCatalog(expected: {
  rootName: string;
  destinationKey: string;
  keyFingerprint: string;
}): DedupCatalog {
  return {
    version: DEDUP_CATALOG_VERSION,
    algorithm: DEDUP_CATALOG_ALGORITHM,
    rootName: expected.rootName,
    destinationKey: expected.destinationKey,
    keyFingerprint: expected.keyFingerprint,
    files: {},
  };
}

export type DedupCatalogMismatch =
  | 'algorithm'
  | 'root'
  | 'destination'
  | 'key';

/** Why a stored catalog cannot be reused for this run, or null when compatible. */
export function dedupCatalogMismatch(
  catalog: Pick<DedupCatalog, 'algorithm' | 'rootName' | 'destinationKey' | 'keyFingerprint'>,
  expected: { rootName: string; destinationKey: string; keyFingerprint: string }
): DedupCatalogMismatch | null {
  if (catalog.algorithm !== DEDUP_CATALOG_ALGORITHM) return 'algorithm';
  if (catalog.rootName !== expected.rootName) return 'root';
  if (catalog.destinationKey !== expected.destinationKey) return 'destination';
  if (catalog.keyFingerprint !== expected.keyFingerprint) return 'key';
  return null;
}

export const DEDUP_CATALOG_MISMATCH_LABEL: Record<DedupCatalogMismatch, string> = {
  algorithm: 'chunker algorithm changed',
  root: 'archive root changed',
  destination: 'destination changed',
  key: 'encryption key or recipients changed',
};

export async function readDedupCatalog(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): Promise<DedupCatalogReadResult> {
  const catalogPath = resolveDedupCatalogPath(configId, options);
  if (!catalogPath) return { catalog: null, status: 'disabled' };
  let raw: Buffer;
  try {
    raw = await fs.readFile(catalogPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { catalog: null, status: 'missing' };
    }
    return { catalog: null, status: 'corrupt', reason: describeError(error) };
  }
  if (raw.byteLength > MAX_DEDUP_CATALOG_BYTES) {
    return {
      catalog: null,
      status: 'corrupt',
      reason: `file exceeds ${MAX_DEDUP_CATALOG_BYTES} bytes`,
    };
  }
  let text: string;
  try {
    const json = gunzipSync(raw, { maxOutputLength: MAX_DEDUP_CATALOG_BYTES });
    if (json.byteLength > MAX_DEDUP_CATALOG_BYTES) {
      return {
        catalog: null,
        status: 'corrupt',
        reason: `decompressed size exceeds ${MAX_DEDUP_CATALOG_BYTES} bytes`,
      };
    }
    text = json.toString('utf8');
  } catch (error) {
    return { catalog: null, status: 'corrupt', reason: `invalid gzip: ${describeError(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { catalog: null, status: 'corrupt', reason: `invalid JSON: ${describeError(error)}` };
  }
  const result = dedupCatalogSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    return {
      catalog: null,
      status: 'corrupt',
      reason: issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'schema mismatch',
    };
  }
  return { catalog: result.data, status: 'ok' };
}

/** Atomically write the catalog (temp file + rename, 0600). Returns false if disabled. */
export async function writeDedupCatalog(
  configId: string,
  catalog: DedupCatalog,
  options: DedupCatalogLocationOptions = {}
): Promise<boolean> {
  const catalogPath = resolveDedupCatalogPath(configId, options);
  if (!catalogPath) return false;
  const parsed = dedupCatalogSchema.parse(catalog);
  const json = Buffer.from(JSON.stringify(parsed), 'utf8');
  if (json.byteLength > MAX_DEDUP_CATALOG_BYTES) {
    throw new Error(
      `Dedup catalog for ${configId} exceeds maximum size of ${MAX_DEDUP_CATALOG_BYTES} bytes`
    );
  }
  const gz = gzipSync(json, { level: 6 });
  const dir = path.dirname(catalogPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(catalogPath)}.${randomBytes(6).toString('hex')}.tmp`
  );
  let tempCreated = false;
  try {
    const handle = await fs.open(tempPath, 'wx', 0o600);
    tempCreated = true;
    try {
      await handle.writeFile(gz);
      await handle.sync().catch(() => {});
    } finally {
      await handle.close();
    }
    await fs.chmod(tempPath, 0o600).catch(() => {});
    await fs.rename(tempPath, catalogPath);
    tempCreated = false;
    return true;
  } catch (error) {
    if (tempCreated) await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Remove the catalog for a deleted backup config (best-effort callers catch). */
export async function removeDedupCatalog(
  configId: string,
  options: DedupCatalogLocationOptions = {}
): Promise<boolean> {
  const catalogPath = resolveDedupCatalogPath(configId, options);
  if (!catalogPath) return false;
  try {
    await fs.unlink(catalogPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return true;
}
