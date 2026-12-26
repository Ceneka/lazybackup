/**
 * History file browser: resolves a run's artifact, lists/search files, and
 * streams selected files or a tar.gz download. Archive indexes are built in
 * the background (one job per history id, cancelable) and cached locally.
 */
import { createReadStream } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { Readable, PassThrough } from 'stream';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import {
  backupHistory,
  peers,
  s3Profiles,
  servers,
} from '@/lib/db/schema';
import { stripChunkManifestSuffix } from '@/lib/dedup/suffix';
import {
  effectiveRestoreConfig,
  parseRestoreSnapshot,
  type EffectiveRestoreConfig,
} from './restore-snapshot';
import { isChunkManifestArtifactPath, openDedupArtifactSource } from './dedup-restore';
import {
  archiveEntryTypeForApi,
  archiveIndexIsCurrent,
  buildArchiveIndexFromHandle,
  collectNeededChunkIndicesForSelection,
  computeNeededChunkIndicesForRanges,
  createArchiveSelectionTarGzStream,
  normalizeSelectionPaths,
  openArchiveRawRangeSource,
  openPreparedArchiveMemberStream,
  stageArchiveSelectionSequential,
  stageArchiveSelectionWithHandle,
  validateArchiveSelection,
  type ArchiveContentHandle,
  type SelectionStageResult,
} from './archive-content';
import {
  archiveEntryLinkTargetBytes,
  archiveEntryPathBytes,
} from './archive-index';
import {
  scanArchiveIndex,
  type ArchiveIndexEntry,
} from './archive-index';
import {
  createTreeTarGzStream,
  listTreeDirectory,
  normalizeTreeRequestPath,
  openTreeFileStream,
  searchTree,
  statTreeEntry,
  validateTreeSelection,
  type TreeEntry,
  type TreeLocation,
  openS3TreeLocation,
} from './tree-files';
import { toS3ProfileConfig } from './destination-prep';
import { normalizeS3Prefix } from './destination';
import {
  parseS3ArtifactPath,
  withS3Client,
  type S3ProfileConfig,
} from '@/lib/s3';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
} from '@/lib/ssh';
import type { SshSession } from '@/lib/ssh/session';
import type { SshCommandTarget } from '@/lib/ssh/stream-command';
import {
  buildRemotePathKindCommand,
  parseRemotePathKind,
} from './remote-path-probe';
import { readRawSizesCache } from '@/lib/dedup/raw-sizes';
import { restoreRequestError } from './restore-errors';
import {
  PeerRecallPendingError,
  PEER_RECALL_WAITING_MESSAGE,
} from '@/lib/peer/recall-pending';
import { sanitizeDownloadFilename } from './restore-eligibility';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;
type HistoryRow = typeof backupHistory.$inferSelect;

export type BackupFileEntry = {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
  mode: number;
  linkTarget?: string;
};

export type FileIndexProgress = {
  processedBytes: number;
  totalBytes: number | null;
};

export type BackupFileListing =
  | {
      status: 'ready';
      entries: BackupFileEntry[];
      nextCursor: string | null;
      truncated?: boolean;
    }
  | { status: 'indexing'; progress?: FileIndexProgress }
  | { status: 'waiting'; recallId: string; message: string };

export type FileDownloadResult =
  | {
      status: 'ready';
      stream: Readable;
      filename: string;
      contentType: string;
      contentLength: number | null;
    }
  | { status: 'indexing'; progress?: FileIndexProgress }
  | { status: 'waiting'; recallId: string; message: string };

export type FileBrowserContext = {
  historyId: string;
  configId: string;
  history: HistoryRow;
  configName: string;
  effective: EffectiveRestoreConfig;
  endpoints: {
    destinationServer: ServerRow | null;
    destinationS3Profile: S3ProfileRow | null;
    destinationPeer: PeerRow | null;
    sourceServer: ServerRow | null;
    sourceS3Profile: S3ProfileRow | null;
  };
  artifactPath: string;
  artifactSha256: string | null;
  sourceType: 'path' | 'docker_volume';
  destinationKind: 'local' | 'server' | 's3' | 'peer';
  artifactKind: 'tree' | 'archive';
  candidateRootName: string | null;
  treeKind: 'local' | 'server' | 's3' | null;
  treeRoot: string | null;
  treeS3Profile: S3ProfileConfig | null;
  treeS3Bucket: string | null;
};

function normalizeServer(server: ServerRow): ServerRow {
  return {
    ...server,
    password: server.password || null,
    privateKey: server.privateKey || null,
    sshKeyId: server.sshKeyId || null,
    systemKeyPath: server.systemKeyPath || null,
  };
}

function slugifyArchiveBase(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'backup';
}

function stableArchiveRootName(sourcePath: string, fallback: string): string {
  const base = path.posix.basename(sourcePath.replace(/\\/g, '/').replace(/\/+$/, ''));
  if (!base || base === '.' || base === '..' || base.includes('\0')) return fallback;
  return base;
}

function looksLikePathArchiveName(name: string): boolean {
  const lower = stripChunkManifestSuffix(name).toLowerCase();
  return (
    lower.endsWith('.tar.gz.age') ||
    lower.endsWith('.tgz.age') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.age')
  );
}

async function loadFileEndpointRows(
  effective: EffectiveRestoreConfig
): Promise<FileBrowserContext['endpoints']> {
  const destinationServer =
    effective.destinationKind === 'server' && effective.destinationServerId
      ? (await db.query.servers.findFirst({
          where: eq(servers.id, effective.destinationServerId),
        })) ?? null
      : null;
  const destinationS3Profile =
    effective.destinationKind === 's3' && effective.destinationS3ProfileId
      ? (await db.query.s3Profiles.findFirst({
          where: eq(s3Profiles.id, effective.destinationS3ProfileId),
        })) ?? null
      : null;
  const destinationPeer =
    effective.destinationKind === 'peer' && effective.destinationPeerId
      ? (await db.query.peers.findFirst({
          where: eq(peers.id, effective.destinationPeerId),
        })) ?? null
      : null;
  const sourceServer =
    effective.sourceKind === 'server' && effective.serverId
      ? (await db.query.servers.findFirst({
          where: eq(servers.id, effective.serverId),
        })) ?? null
      : null;
  const sourceS3Profile =
    effective.sourceKind === 's3' && effective.sourceS3ProfileId
      ? (await db.query.s3Profiles.findFirst({
          where: eq(s3Profiles.id, effective.sourceS3ProfileId),
        })) ?? null
      : null;
  return {
    destinationServer,
    destinationS3Profile,
    destinationPeer,
    sourceServer,
    sourceS3Profile,
  };
}

async function probeServerPathKind(
  server: ServerRow,
  remotePath: string
): Promise<'dir' | 'file' | 'missing'> {
  let ssh: SshSession | null = null;
  try {
    ssh = await connectToServer(normalizeServer(server));
    const probe = await ssh.execCommand(buildRemotePathKindCommand(remotePath));
    return parseRemotePathKind(probe.stdout);
  } finally {
    if (ssh) await ssh.disposeAsync().catch(() => {});
  }
}

export async function resolveFileBrowserContext(
  historyId: string
): Promise<FileBrowserContext> {
  const historyEntry = await db.query.backupHistory.findFirst({
    where: eq(backupHistory.id, historyId),
    with: {
      backupConfig: {
        with: {
          server: true,
          destinationServer: true,
          destinationS3Profile: true,
          destinationPeer: true,
          sourceS3Profile: true,
          sourceGitRepo: true,
        },
      },
    },
  });
  if (!historyEntry) {
    throw restoreRequestError('Backup history entry not found', 'not-found', 404);
  }
  const config = historyEntry.backupConfig;
  if (!config) {
    throw restoreRequestError(
      'Backup configuration not found for this history entry',
      'not-found',
      404
    );
  }
  const snapshot = parseRestoreSnapshot(historyEntry.configSnapshot);
  const effective = effectiveRestoreConfig(snapshot, config);
  if (effective.sourceType !== 'path' && effective.sourceType !== 'docker_volume') {
    throw restoreRequestError(
      'Browsing files is only supported for path and Docker volume backups',
      'not-restorable',
      400
    );
  }
  if (historyEntry.status !== 'success') {
    throw restoreRequestError(
      'Only successful backups can be browsed',
      'not-restorable',
      400
    );
  }
  if (!historyEntry.artifactPath) {
    throw restoreRequestError(
      'This backup has no stored artifact path',
      'artifact-missing',
      400
    );
  }
  if (historyEntry.artifactRemoved) {
    const reason = historyEntry.artifactRemovedReason?.trim();
    throw restoreRequestError(
      reason ? `This backup is no longer available: ${reason}` : 'artifact removed by retention',
      'artifact-removed',
      400
    );
  }
  const endpoints = await loadFileEndpointRows(effective);
  const destinationKind = effective.destinationKind;
  if (destinationKind === 'server') {
    if (!endpoints.destinationServer) {
      throw restoreRequestError(
        'Destination server is missing; cannot read the artifact',
        'destination-missing'
      );
    }
    if (endpoints.destinationServer.authType !== 'key') {
      throw restoreRequestError(
        'Browsing this backup needs SSH key authentication on the destination server (password-only cannot pull the artifact).',
        'not-restorable'
      );
    }
  }
  if (destinationKind === 's3' && !endpoints.destinationS3Profile) {
    throw restoreRequestError(
      'Destination S3 profile is missing; cannot read the artifact',
      'destination-missing'
    );
  }
  if (destinationKind === 'peer' && !endpoints.destinationPeer) {
    throw restoreRequestError(
      'Destination peer is missing; cannot read the artifact',
      'destination-missing'
    );
  }

  const artifactPath = historyEntry.artifactPath;
  const artifactSha256 = historyEntry.artifactSha256 ?? null;
  const candidateRootName =
    effective.sourceType === 'path'
      ? stableArchiveRootName(
          effective.sourcePath,
          slugifyArchiveBase(config.name || 'backup')
        )
      : null;

  let artifactKind: 'tree' | 'archive' = 'archive';
  let treeKind: FileBrowserContext['treeKind'] = null;
  let treeRoot: string | null = null;
  let treeS3Profile: S3ProfileConfig | null = null;
  let treeS3Bucket: string | null = null;

  if (isChunkManifestArtifactPath(artifactPath, effective.enableDedup)) {
    artifactKind = 'archive';
  } else if (effective.sourceType === 'docker_volume' || destinationKind === 'peer') {
    artifactKind = 'archive';
  } else if (destinationKind === 's3') {
    const parsed = parseS3ArtifactPath(artifactPath);
    if (!parsed) {
      throw restoreRequestError(
        `Invalid S3 artifact path: ${artifactPath}`,
        'artifact-missing'
      );
    }
    if (looksLikePathArchiveName(parsed.key)) {
      artifactKind = 'archive';
    } else {
      artifactKind = 'tree';
      treeKind = 's3';
      treeS3Profile = toS3ProfileConfig(endpoints.destinationS3Profile!);
      treeS3Bucket = parsed.bucket;
      treeRoot = normalizeS3Prefix(parsed.key);
    }
  } else if (destinationKind === 'local') {
    const st = await fs.lstat(artifactPath).catch(() => null);
    if (!st) {
      throw restoreRequestError(
        `Backup artifact not found on disk: ${artifactPath}`,
        'artifact-missing'
      );
    }
    if (st.isDirectory()) {
      artifactKind = 'tree';
      treeKind = 'local';
      treeRoot = path.resolve(artifactPath);
    } else {
      artifactKind = 'archive';
    }
  } else {
    // destinationKind === 'server'
    const kind = await probeServerPathKind(endpoints.destinationServer!, artifactPath);
    if (kind === 'missing') {
      throw restoreRequestError(
        `Backup artifact not found on dest server: ${artifactPath}`,
        'artifact-missing'
      );
    }
    if (kind === 'dir') {
      artifactKind = 'tree';
      treeKind = 'server';
      treeRoot = artifactPath;
    } else {
      artifactKind = 'archive';
    }
  }

  return {
    historyId: historyEntry.id,
    configId: historyEntry.configId,
    history: historyEntry,
    configName: config.name || 'backup',
    effective,
    endpoints,
    artifactPath,
    artifactSha256,
    sourceType: effective.sourceType,
    destinationKind,
    artifactKind,
    candidateRootName,
    treeKind,
    treeRoot,
    treeS3Profile,
    treeS3Bucket,
  };
}

// ---------------------------------------------------------------------------
// Archive handle + index jobs
// ---------------------------------------------------------------------------

export async function openContextArchiveHandle(
  ctx: FileBrowserContext,
  signal?: AbortSignal,
  options: {
    neededChunkIndices?: readonly number[];
    lazyPeerPacks?: boolean;
  } = {}
): Promise<ArchiveContentHandle> {
  if (isChunkManifestArtifactPath(ctx.artifactPath, ctx.effective.enableDedup)) {
    const source = await openDedupArtifactSource({
      artifactPath: ctx.artifactPath,
      destinationKind: ctx.destinationKind,
      destinationS3Profile: ctx.endpoints.destinationS3Profile,
      destinationPeer: ctx.endpoints.destinationPeer,
      destinationServer: ctx.endpoints.destinationServer,
      expectedSha256: ctx.artifactSha256,
      decrypt: true,
      enableDedup: ctx.effective.enableDedup,
      historyId: ctx.historyId,
      configId: ctx.configId,
      neededChunkIndices: options.neededChunkIndices,
      lazyPacks: options.lazyPeerPacks,
      signal,
    });
    return {
      kind: 'dedup',
      source,
      cleanup: async () => {
        await source.dispose().catch(() => {});
      },
    };
  }
  const { resolveLocalRestoreArtifact } = await import('@/lib/backup');
  const resolved = await resolveLocalRestoreArtifact({
    artifactPath: ctx.artifactPath,
    destinationKind: ctx.destinationKind,
    destinationS3Profile: ctx.endpoints.destinationS3Profile,
    destinationPeer: ctx.endpoints.destinationPeer,
    destinationServer: ctx.endpoints.destinationServer,
    enableDedup: ctx.effective.enableDedup,
    expectedSha256: ctx.artifactSha256,
    historyId: ctx.historyId,
    configId: ctx.configId,
    decrypt: true,
    signal,
  });
  return {
    kind: 'file',
    localPath: resolved.localPath,
    tempDir: resolved.tempDir,
    cleanup: async () => {
      if (resolved.tempDir) {
        await fs.rm(resolved.tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

type IndexState =
  | {
      status: 'running';
      controller: AbortController;
      progress: FileIndexProgress | null;
      promise: Promise<void>;
    }
  | { status: 'waiting'; recallId: string; message: string }
  | { status: 'failed'; message: string };

type IndexGlobal = typeof globalThis & {
  __lazybackupArchiveIndexStates?: Map<string, IndexState>;
};

function indexStates(): Map<string, IndexState> {
  const g = globalThis as IndexGlobal;
  g.__lazybackupArchiveIndexStates ??= new Map();
  return g.__lazybackupArchiveIndexStates;
}

/** Cancel an in-flight background index build (history delete / shutdown). */
export function cancelArchiveIndexJob(historyId: string): void {
  const state = indexStates().get(historyId);
  if (state?.status === 'running') state.controller.abort();
  indexStates().delete(historyId);
}

async function runArchiveIndexBuild(
  ctx: FileBrowserContext,
  signal: AbortSignal,
  onProgress: (progress: FileIndexProgress) => void
): Promise<void> {
  const handle = await openContextArchiveHandle(ctx, signal, { lazyPeerPacks: true });
  try {
    await buildArchiveIndexFromHandle(handle, {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
      sourceType: ctx.sourceType,
      candidateRootName: ctx.candidateRootName,
      signal,
      onProgress,
    });
  } finally {
    await handle.cleanup().catch(() => {});
  }
}

function startIndexJob(ctx: FileBrowserContext): Extract<IndexState, { status: 'running' }> {
  const controller = new AbortController();
  const state: Extract<IndexState, { status: 'running' }> = {
    status: 'running',
    controller,
    progress: null,
    promise: Promise.resolve(),
  };
  state.promise = (async () => {
    try {
      await runArchiveIndexBuild(ctx, controller.signal, (progress) => {
        if (indexStates().get(ctx.historyId) === state) state.progress = progress;
      });
      if (indexStates().get(ctx.historyId) === state) {
        indexStates().delete(ctx.historyId);
      }
    } catch (error) {
      if (indexStates().get(ctx.historyId) === state) {
        if (error instanceof PeerRecallPendingError) {
          indexStates().set(ctx.historyId, {
            status: 'waiting',
            recallId: error.recallId,
            message: error.message || PEER_RECALL_WAITING_MESSAGE,
          });
        } else if (controller.signal.aborted) {
          indexStates().delete(ctx.historyId);
        } else {
          indexStates().set(ctx.historyId, {
            status: 'failed',
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  })();
  indexStates().set(ctx.historyId, state);
  return state;
}

export type EnsureIndexResult =
  | { status: 'ready' }
  | { status: 'indexing'; progress?: FileIndexProgress }
  | { status: 'waiting'; recallId: string; message: string }
  | { status: 'error'; message: string };

export async function ensureArchiveIndexReady(
  ctx: FileBrowserContext,
  options: { wait?: boolean; signal?: AbortSignal } = {}
): Promise<EnsureIndexResult> {
  const params = {
    historyId: ctx.historyId,
    artifactPath: ctx.artifactPath,
    artifactSha256: ctx.artifactSha256,
  };
  if (await archiveIndexIsCurrent(params)) return { status: 'ready' };
  const wait = options.wait === true;
  let state = indexStates().get(ctx.historyId);
  if (state?.status === 'running') {
    if (!wait) return { status: 'indexing', progress: state.progress ?? undefined };
    await state.promise;
    options.signal?.throwIfAborted();
    if (await archiveIndexIsCurrent(params)) return { status: 'ready' };
    state = indexStates().get(ctx.historyId);
    if (!state) return { status: 'ready' };
  }
  if (state?.status === 'waiting') {
    if (!wait) {
      // Re-check the peer recall in the background while still reporting waiting.
      const previous = state;
      indexStates().delete(ctx.historyId);
      startIndexJob(ctx);
      return { status: 'waiting', recallId: previous.recallId, message: previous.message };
    }
    indexStates().delete(ctx.historyId);
    state = undefined;
  }
  if (state?.status === 'failed') {
    indexStates().delete(ctx.historyId);
    if (wait) throw new Error(`Could not index the archive: ${state.message}`);
    return { status: 'error', message: state.message };
  }
  if (wait) {
    // Build inline with the caller's abort signal, registered so concurrent
    // requests see the running job.
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) controller.abort(options.signal.reason);
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    const inlineState: Extract<IndexState, { status: 'running' }> = {
      status: 'running',
      controller,
      progress: null,
      promise: Promise.resolve(),
    };
    indexStates().set(ctx.historyId, inlineState);
    try {
      await runArchiveIndexBuild(ctx, controller.signal, (progress) => {
        inlineState.progress = progress;
      });
      if (indexStates().get(ctx.historyId) === inlineState) {
        indexStates().delete(ctx.historyId);
      }
      return { status: 'ready' };
    } catch (error) {
      if (indexStates().get(ctx.historyId) === inlineState) {
        indexStates().delete(ctx.historyId);
      }
      if (error instanceof PeerRecallPendingError) {
        indexStates().set(ctx.historyId, {
          status: 'waiting',
          recallId: error.recallId,
          message: error.message || PEER_RECALL_WAITING_MESSAGE,
        });
        return {
          status: 'waiting',
          recallId: error.recallId,
          message: error.message || PEER_RECALL_WAITING_MESSAGE,
        };
      }
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
  const job = startIndexJob(ctx);
  return { status: 'indexing', progress: job.progress ?? undefined };
}

// ---------------------------------------------------------------------------
// Tree location helpers
// ---------------------------------------------------------------------------

async function openTreeLocation(
  ctx: FileBrowserContext,
  signal: AbortSignal | undefined
): Promise<{ loc: TreeLocation; cleanup: () => Promise<void> }> {
  if (ctx.artifactKind !== 'tree' || !ctx.treeKind || ctx.treeRoot == null) {
    throw new Error('Backup artifact is not a tree');
  }
  if (ctx.treeKind === 'local') {
    return {
      loc: { kind: 'local', root: ctx.treeRoot },
      cleanup: async () => {},
    };
  }
  if (ctx.treeKind === 's3') {
    return {
      loc: await openS3TreeLocation({
        profile: ctx.treeS3Profile!,
        bucket: ctx.treeS3Bucket!,
        prefix: ctx.treeRoot,
        manifestSha256: ctx.artifactSha256,
        signal,
      }),
      cleanup: async () => {},
    };
  }
  const server = normalizeServer(ctx.endpoints.destinationServer!);
  let ssh: SshSession | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  try {
    ssh = await connectToServer(server, signal ? { signal } : undefined);
    const privateKey = await resolvePrivateKeyForServer(server);
    const identity = await writeTemporarySshIdentityFile(privateKey);
    cleanupIdentity = identity.cleanup;
    const target: SshCommandTarget = {
      username: server.username,
      host: server.host,
      port: server.port,
      identityKeyPath: identity.path,
    };
    const session = ssh;
    const cleanup = async () => {
      await cleanupIdentity?.().catch(() => {});
      await session.disposeAsync().catch(() => {});
    };
    return {
      loc: { kind: 'ssh', root: ctx.treeRoot, ssh: session, target },
      cleanup,
    };
  } catch (error) {
    await cleanupIdentity?.().catch(() => {});
    if (ssh) await ssh.disposeAsync().catch(() => {});
    throw error;
  }
}

function treeEntryToApi(entry: TreeEntry): BackupFileEntry {
  return {
    name: entry.name,
    path: entry.path,
    type: entry.type,
    size: entry.size,
    mtime: entry.mtime,
    mode: entry.mode,
    ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
  };
}

function archiveEntryToApi(entry: ArchiveIndexEntry): BackupFileEntry {
  const name = entry.path.includes('/')
    ? entry.path.slice(entry.path.lastIndexOf('/') + 1)
    : entry.path;
  const type = archiveEntryTypeForApi(entry);
  const linkTarget =
    entry.type === 'symlink' ? archiveEntryLinkTargetBytes(entry).toString('utf8') : undefined;
  return {
    name,
    path: entry.path,
    type,
    size: type === 'file' ? entry.size : 0,
    mtime: entry.mtime,
    mode: entry.mode,
    ...(linkTarget !== undefined ? { linkTarget } : {}),
  };
}

function parseCursor(cursor: string | null | undefined): number {
  if (cursor == null || cursor === '') return 0;
  if (!/^\d+$/.test(cursor)) {
    throw restoreRequestError('Invalid cursor', 'invalid-request');
  }
  const value = Number(cursor);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw restoreRequestError('Invalid cursor', 'invalid-request');
  }
  return value;
}

function parseLimit(limitRaw: string | null | undefined): number {
  if (limitRaw == null || limitRaw === '') return 100;
  if (!/^\d+$/.test(limitRaw)) {
    throw restoreRequestError('limit must be a positive integer', 'invalid-request');
  }
  const value = Number(limitRaw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 500) {
    throw restoreRequestError('limit must be between 1 and 500', 'invalid-request');
  }
  return value;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

async function listArchiveFiles(
  ctx: FileBrowserContext,
  options: {
    path: string;
    search: string;
    cursor: string | null | undefined;
    limit: number;
    signal?: AbortSignal;
  }
): Promise<BackupFileListing> {
  const ready = await ensureArchiveIndexReady(ctx, { wait: false });
  if (ready.status === 'indexing') {
    return { status: 'indexing', ...(ready.progress ? { progress: ready.progress } : {}) };
  }
  if (ready.status === 'waiting') {
    return { status: 'waiting', recallId: ready.recallId, message: ready.message };
  }
  if (ready.status === 'error') {
    throw new Error(`Could not index the archive: ${ready.message}`);
  }
  const expected = { artifactPath: ctx.artifactPath, artifactSha256: ctx.artifactSha256 };
  const dirPath = options.path;
  const search = options.search.trim();
  if (search) {
    const cursorOrdinal = parseCursor(options.cursor);
    const entries: BackupFileEntry[] = [];
    let ordinal = 0;
    let nextCursor: string | null = null;
    let foundPath = dirPath === '';
    const needle = search.toLowerCase();
    for await (const entry of scanArchiveIndex(ctx.historyId, expected)) {
      options.signal?.throwIfAborted();
      const current = ordinal;
      ordinal += 1;
      if (dirPath && (entry.path === dirPath || entry.path.startsWith(`${dirPath}/`))) {
        foundPath = true;
      }
      if (current < cursorOrdinal) continue;
      if (dirPath && entry.path !== dirPath && !entry.path.startsWith(`${dirPath}/`)) continue;
      if (entry.path === '') continue;
      const lower = entry.path.toLowerCase();
      const name = entry.path.includes('/')
        ? entry.path.slice(entry.path.lastIndexOf('/') + 1)
        : entry.path;
      if (!lower.includes(needle) && !name.toLowerCase().includes(needle)) continue;
      entries.push(archiveEntryToApi(entry));
      if (entries.length >= options.limit) {
        nextCursor = String(ordinal);
        break;
      }
    }
    if (!foundPath) {
      throw restoreRequestError(`Path not found in backup: ${dirPath}`, 'invalid-request');
    }
    return { status: 'ready', entries, nextCursor };
  }

  // Directory listing: scan the index and keep only direct children of dirPath.
  const children = new Map<string, BackupFileEntry>();
  let found = dirPath === '';
  let notDirectory = false;
  for await (const entry of scanArchiveIndex(ctx.historyId, expected)) {
    options.signal?.throwIfAborted();
    if (entry.path === '') continue;
    if (dirPath) {
      if (entry.path === dirPath) {
        found = true;
        if (entry.type !== 'dir') notDirectory = true;
        continue;
      }
      if (!entry.path.startsWith(`${dirPath}/`)) continue;
      found = true;
      const rest = entry.path.slice(dirPath.length + 1);
      if (rest.includes('/')) {
        const segment = rest.slice(0, rest.indexOf('/'));
        const childPath = `${dirPath}/${segment}`;
        if (!children.has(childPath)) {
          children.set(childPath, {
            name: segment,
            path: childPath,
            type: 'dir',
            size: 0,
            mtime: 0,
            mode: 0o755,
          });
        }
        continue;
      }
      children.set(entry.path, archiveEntryToApi(entry));
    } else {
      found = true;
      if (entry.path.includes('/')) {
        const segment = entry.path.slice(0, entry.path.indexOf('/'));
        if (!children.has(segment)) {
          children.set(segment, {
            name: segment,
            path: segment,
            type: 'dir',
            size: 0,
            mtime: 0,
            mode: 0o755,
          });
        }
        continue;
      }
      children.set(entry.path, archiveEntryToApi(entry));
    }
  }
  if (!found) {
    throw restoreRequestError(`Path not found in backup: ${dirPath}`, 'invalid-request');
  }
  if (notDirectory) {
    throw restoreRequestError(`Not a directory in backup: ${dirPath}`, 'invalid-request');
  }
  const sorted = [...children.values()].sort((a, b) => a.name.localeCompare(b.name));
  const afterCursor = options.cursor
    ? sorted.filter((entry) => entry.path.localeCompare(options.cursor!) > 0)
    : sorted;
  const page = afterCursor.slice(0, options.limit);
  const nextCursor =
    afterCursor.length > options.limit ? page[page.length - 1]!.path : null;
  return { status: 'ready', entries: page, nextCursor };
}

export async function listHistoryFiles(
  historyId: string,
  params: {
    path?: string | null;
    search?: string | null;
    cursor?: string | null;
    limit?: string | number | null;
    signal?: AbortSignal;
  } = {}
): Promise<BackupFileListing> {
  const ctx = await resolveFileBrowserContext(historyId);
  const limit =
    typeof params.limit === 'number'
      ? params.limit
      : parseLimit(params.limit == null ? null : String(params.limit));
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw restoreRequestError('limit must be between 1 and 500', 'invalid-request');
  }
  if (ctx.artifactKind === 'archive') {
    const dirPath = normalizeTreeRequestPath(params.path ?? '');
    return listArchiveFiles(ctx, {
      path: dirPath,
      search: params.search ?? '',
      cursor: params.cursor,
      limit,
      signal: params.signal,
    });
  }
  const dirPath = normalizeTreeRequestPath(params.path ?? '');
  const search = (params.search ?? '').trim();
  const { loc, cleanup } = await openTreeLocation(ctx, params.signal);
  try {
    if (search) {
      const result = await searchTree(
        loc,
        dirPath,
        search,
        Math.min(limit, 200),
        params.signal
      );
      return {
        status: 'ready',
        entries: result.entries.map(treeEntryToApi),
        nextCursor: null,
        ...(result.truncated ? { truncated: true } : {}),
      };
    }
    const entries = await listTreeDirectory(loc, dirPath, params.signal);
    const sorted = entries.slice().sort((a, b) => a.name.localeCompare(b.name));
    const afterCursor = params.cursor
      ? sorted.filter((entry) => entry.path.localeCompare(params.cursor!) > 0)
      : sorted;
    const page = afterCursor.slice(0, limit);
    const nextCursor =
      afterCursor.length > limit ? page[page.length - 1]!.path : null;
    return {
      status: 'ready',
      entries: page.map(treeEntryToApi),
      nextCursor,
    };
  } finally {
    await cleanup();
  }
}

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

function safeAttachmentFilename(name: string, fallback = 'backup'): string {
  const sanitized = sanitizeDownloadFilename(name || fallback);
  return sanitized || fallback;
}

function attachCleanup(stream: Readable, cleanup: () => Promise<void> | void): Readable {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    void Promise.resolve(cleanup()).catch(() => {});
  };
  stream.once('close', run);
  stream.once('error', run);
  stream.once('end', run);
  return stream;
}

async function findArchiveEntryByPath(
  ctx: FileBrowserContext,
  relPath: string,
  signal?: AbortSignal
): Promise<ArchiveIndexEntry | null> {
  const expected = { artifactPath: ctx.artifactPath, artifactSha256: ctx.artifactSha256 };
  let found: ArchiveIndexEntry | null = null;
  for await (const entry of scanArchiveIndex(ctx.historyId, expected)) {
    signal?.throwIfAborted();
    if (entry.path === relPath) found = entry;
  }
  return found;
}

async function openArchiveSingleFile(
  ctx: FileBrowserContext,
  entry: ArchiveIndexEntry,
  signal?: AbortSignal
): Promise<{ stream: Readable; contentLength: number }> {
  let neededChunkIndices: number[] | undefined;
  if (ctx.artifactSha256) {
    const rawSizes = await readRawSizesCache(ctx.artifactSha256);
    if (rawSizes) {
      try {
        const needed = computeNeededChunkIndicesForRanges(rawSizes, [
          { offset: entry.dataStart, length: entry.size },
        ]);
        if (needed.length > 0) neededChunkIndices = needed;
      } catch {
        neededChunkIndices = undefined;
      }
    }
  }
  const handle = await openContextArchiveHandle(
    ctx,
    signal,
    neededChunkIndices ? { neededChunkIndices } : undefined
  );
  try {
    if (handle.kind === 'dedup') {
      const raw = await openArchiveRawRangeSource(handle, { signal });
      const stream = raw.read(entry.dataStart, entry.size, signal);
      return {
        stream: attachCleanup(stream, async () => {
          await raw.close().catch(() => {});
          await handle.cleanup().catch(() => {});
        }),
        contentLength: entry.size,
      };
    }
    // Non-dedup: one filtered sequential pass to a temporary tar.gz, then
    // stream just that member's bytes out of it.
    const staged = await stageArchiveSelectionSequential(handle, {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
      sourceType: ctx.sourceType,
      candidateRootName: ctx.candidateRootName,
      includePaths: [entry.path],
      mode: 'path',
      signal,
    });
    const stream = openPreparedArchiveMemberStream(
      staged.tarGzPath,
      archiveEntryPathBytes(entry),
      { signal }
    );
    return {
      stream: attachCleanup(stream, async () => {
        await fs.rm(staged.tempDir, { recursive: true, force: true }).catch(() => {});
        await handle.cleanup().catch(() => {});
      }),
      contentLength: entry.size,
    };
  } catch (error) {
    await handle.cleanup().catch(() => {});
    throw error;
  }
}

async function openArchiveSelectionTarGz(
  ctx: FileBrowserContext,
  selection: string[],
  signal?: AbortSignal
): Promise<Readable> {
  let neededChunkIndices: number[] | undefined;
  if (ctx.artifactSha256) {
    const rawSizes = await readRawSizesCache(ctx.artifactSha256);
    if (rawSizes) {
      try {
        const needed = await collectNeededChunkIndicesForSelection(
          {
            historyId: ctx.historyId,
            artifactPath: ctx.artifactPath,
            artifactSha256: ctx.artifactSha256,
            candidateRootName: ctx.candidateRootName,
            signal,
          },
          selection,
          rawSizes
        );
        if (needed.length > 0) neededChunkIndices = needed;
      } catch {
        neededChunkIndices = undefined;
      }
    }
  }
  const handle = await openContextArchiveHandle(
    ctx,
    signal,
    neededChunkIndices ? { neededChunkIndices } : undefined
  );
  const expected = { artifactPath: ctx.artifactPath, artifactSha256: ctx.artifactSha256 };
  try {
    if (handle.kind === 'dedup') {
      const raw = await openArchiveRawRangeSource(handle, { signal });
      const stream = await createArchiveSelectionTarGzStream(
        {
          historyId: ctx.historyId,
          artifactPath: ctx.artifactPath,
          artifactSha256: ctx.artifactSha256,
          candidateRootName: ctx.candidateRootName,
          signal,
        },
        selection,
        async (entry) => ({
          stream: raw.read(entry.dataStart, entry.size, signal),
          size: entry.size,
        })
      );
      return attachCleanup(stream, async () => {
        await raw.close().catch(() => {});
        await handle.cleanup().catch(() => {});
      });
    }
    // Non-dedup: one filtered sequential pass to a temporary tar.gz with the
    // original member headers; stream that file straight to the client.
    const staged = await stageArchiveSelectionSequential(handle, {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
      sourceType: ctx.sourceType,
      candidateRootName: ctx.candidateRootName,
      includePaths: selection,
      mode: 'path',
      signal,
    });
    const stream = createReadStream(staged.tarGzPath);
    return attachCleanup(stream, async () => {
      await fs.rm(staged.tempDir, { recursive: true, force: true }).catch(() => {});
      await handle.cleanup().catch(() => {});
    });
  } catch (error) {
    await handle.cleanup().catch(() => {});
    throw error;
  }
}

export type FileDownloadCheck =
  | {
      status: 'ready';
      filename: string;
      contentType: string;
      contentLength: number | null;
    }
  | { status: 'indexing'; progress?: FileIndexProgress }
  | { status: 'waiting'; recallId: string; message: string };

/**
 * Validate a download request without producing the archive/file body (used
 * by `?check=1` so the browser can poll indexing/waiting and surface JSON
 * errors before starting a native download navigation).
 */
export async function checkHistoryFilesDownload(
  historyId: string,
  rawPaths: string[],
  options: { signal?: AbortSignal } = {}
): Promise<FileDownloadCheck> {
  const ctx = await resolveFileBrowserContext(historyId);
  const selection = normalizeSelectionPaths(rawPaths);
  if (ctx.artifactKind === 'tree') {
    const { loc, cleanup } = await openTreeLocation(ctx, options.signal);
    try {
      await validateTreeSelection(loc, selection, options.signal);
      if (selection.length === 1 && selection[0] !== '') {
        const entry = await statTreeEntry(loc, selection[0], options.signal);
        if (entry?.type === 'file') {
          return {
            status: 'ready',
            filename: safeAttachmentFilename(entry.name || 'file'),
            contentType: 'application/octet-stream',
            contentLength: entry.size,
          };
        }
        if (entry?.type === 'symlink') {
          throw restoreRequestError(
            `Refusing to follow symlink ${selection[0]} while downloading`,
            'not-restorable'
          );
        }
      }
      const baseName =
        selection.length === 1 && selection[0] !== ''
          ? selection[0].slice(selection[0].lastIndexOf('/') + 1)
          : `${ctx.configName}-selection`;
      return {
        status: 'ready',
        filename: safeAttachmentFilename(`${baseName}.tar.gz`),
        contentType: 'application/gzip',
        contentLength: null,
      };
    } finally {
      await cleanup();
    }
  }

  const ready = await ensureArchiveIndexReady(ctx, { wait: false });
  if (ready.status === 'indexing') {
    return { status: 'indexing', ...(ready.progress ? { progress: ready.progress } : {}) };
  }
  if (ready.status === 'waiting') {
    return { status: 'waiting', recallId: ready.recallId, message: ready.message };
  }
  if (ready.status === 'error') {
    throw new Error(`Could not index the archive: ${ready.message}`);
  }
  await validateArchiveSelection(
    {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
    },
    selection
  );
  if (selection.length === 1 && selection[0] !== '') {
    const entry = await findArchiveEntryByPath(ctx, selection[0], options.signal);
    if (entry && entry.type === 'file') {
      const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
      return {
        status: 'ready',
        filename: safeAttachmentFilename(name || 'file'),
        contentType: 'application/octet-stream',
        contentLength: entry.size,
      };
    }
    if (entry && entry.type === 'symlink') {
      throw restoreRequestError(
        `Refusing to download symlink ${entry.path} as a file`,
        'not-restorable'
      );
    }
  }
  const baseName =
    selection.length === 1 && selection[0] !== ''
      ? selection[0].slice(selection[0].lastIndexOf('/') + 1)
      : `${ctx.configName}-selection`;
  return {
    status: 'ready',
    filename: safeAttachmentFilename(`${baseName}.tar.gz`),
    contentType: 'application/gzip',
    contentLength: null,
  };
}

export async function downloadHistoryFiles(
  historyId: string,
  rawPaths: string[],
  options: { signal?: AbortSignal } = {}
): Promise<FileDownloadResult> {
  const ctx = await resolveFileBrowserContext(historyId);
  const selection = normalizeSelectionPaths(rawPaths);
  if (ctx.artifactKind === 'tree') {
    const { loc, cleanup } = await openTreeLocation(ctx, options.signal);
    try {
      if (selection.length === 1 && selection[0] !== '') {
        const entry = await statTreeEntry(loc, selection[0], options.signal);
        if (entry?.type === 'file') {
          const stream = await openTreeFileStream(loc, selection[0], options.signal);
          const filename = safeAttachmentFilename(entry.name || 'file');
          return {
            status: 'ready' as const,
            stream: attachCleanup(stream, cleanup),
            filename,
            contentType: 'application/octet-stream',
            contentLength: entry.size,
          };
        }
        if (entry?.type === 'symlink') {
          throw restoreRequestError(
            `Refusing to follow symlink ${selection[0]} while downloading`,
            'not-restorable'
          );
        }
      }
      const stream = await createTreeTarGzStream(loc, selection, options.signal);
      const baseName =
        selection.length === 1 && selection[0] !== ''
          ? selection[0].slice(selection[0].lastIndexOf('/') + 1)
          : `${ctx.configName}-selection`;
      return {
        status: 'ready' as const,
        stream: attachCleanup(stream, cleanup),
        filename: safeAttachmentFilename(`${baseName}.tar.gz`),
        contentType: 'application/gzip',
        contentLength: null,
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  const ready = await ensureArchiveIndexReady(ctx, { wait: false });
  if (ready.status === 'indexing') {
    return { status: 'indexing', ...(ready.progress ? { progress: ready.progress } : {}) };
  }
  if (ready.status === 'waiting') {
    return { status: 'waiting', recallId: ready.recallId, message: ready.message };
  }
  if (ready.status === 'error') {
    throw new Error(`Could not index the archive: ${ready.message}`);
  }
  await validateArchiveSelection(
    {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
    },
    selection
  );
  if (selection.length === 1 && selection[0] !== '') {
    const entry = await findArchiveEntryByPath(ctx, selection[0], options.signal);
    if (entry && entry.type === 'file') {
      const file = await openArchiveSingleFile(ctx, entry, options.signal);
      const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
      return {
        status: 'ready',
        stream: file.stream,
        filename: safeAttachmentFilename(name || 'file'),
        contentType: 'application/octet-stream',
        contentLength: file.contentLength,
      };
    }
    if (entry && entry.type === 'symlink') {
      throw restoreRequestError(
        `Refusing to download symlink ${entry.path} as a file`,
        'not-restorable'
      );
    }
  }
  const stream = await openArchiveSelectionTarGz(ctx, selection, options.signal);
  const baseName =
    selection.length === 1 && selection[0] !== ''
      ? selection[0].slice(selection[0].lastIndexOf('/') + 1)
      : `${ctx.configName}-selection`;
  return {
    status: 'ready',
    stream,
    filename: safeAttachmentFilename(`${baseName}.tar.gz`),
    contentType: 'application/gzip',
    contentLength: null,
  };
}

// Re-export for selective restore callers that resolve context from a history id.
export async function openHistoryArchiveHandle(
  historyId: string,
  signal?: AbortSignal
): Promise<{ ctx: FileBrowserContext; handle: ArchiveContentHandle }> {
  const ctx = await resolveFileBrowserContext(historyId);
  const handle = await openContextArchiveHandle(ctx, signal);
  return { ctx, handle };
}

export async function ensureArchiveIndexForHistory(
  historyId: string,
  options: { signal?: AbortSignal } = {}
): Promise<FileBrowserContext> {
  const ctx = await resolveFileBrowserContext(historyId);
  if (ctx.artifactKind !== 'archive') return ctx;
  const result = await ensureArchiveIndexReady(ctx, { wait: true, signal: options.signal });
  if (result.status !== 'ready') {
    if (result.status === 'waiting') {
      throw new PeerRecallPendingError(result.recallId, result.message);
    }
    if (result.status === 'error') throw new Error(result.message);
  }
  return ctx;
}

export async function stageHistoryArchiveSelection(
  historyId: string,
  includePaths: string[],
  mode: 'path' | 'volume',
  options: { signal?: AbortSignal; tempRoot?: string } = {}
): Promise<{ ctx: FileBrowserContext; staged: SelectionStageResult }> {
  const ctx = await ensureArchiveIndexForHistory(historyId, { signal: options.signal });
  if (ctx.artifactKind !== 'archive') {
    throw restoreRequestError('Backup artifact is not an archive', 'invalid-request');
  }
  const staged = await stageArchiveSelectionWithHandle(
    {
      historyId: ctx.historyId,
      artifactPath: ctx.artifactPath,
      artifactSha256: ctx.artifactSha256,
      sourceType: ctx.sourceType,
      candidateRootName: ctx.candidateRootName,
      signal: options.signal,
      tempRoot: options.tempRoot,
    },
    (signal, openOptions) =>
      openContextArchiveHandle(ctx, signal, openOptions ?? {}),
    includePaths,
    mode
  );
  return { ctx, staged };
}
