/**
 * Verify a backup's deduplicated destination store, using the run history as
 * the manifest trust anchor (each live dedup run records `artifactSha256` of
 * its manifest).
 *
 * Supported destinations: this host, SSH servers, S3 profiles and Bro Space
 * peers. Peer stores keep their manifests/indexes in a local catalog and fetch
 * packs on demand, so the metadata pass reads the catalog; the actual on-disk
 * object checks are handled by verify-peer.ts (the friend hashes its own disk).
 */
import {
  assertSafeManifestRelPath,
  createIndexCachedChunkStore,
  createLocalChunkStore,
  createS3ChunkStore,
  createSshChunkStore,
  isChunkManifestName,
  verifyChunkStore,
  type ChunkStore,
  type DedupVerifyProgress,
  type DedupVerifyResult,
} from '@/lib/dedup';
import { requireDecryptIdentities } from '@/lib/crypto/keys';
import { db } from '@/lib/db';
import { backupHistory, type peers, type s3Profiles, type servers } from '@/lib/db/schema';
import {
  connectToServer,
  resolvePrivateKeyForServer,
  writeTemporarySshIdentityFile,
} from '@/lib/ssh';
import type { SshSession } from '@/lib/ssh/session';
import { parseS3ArtifactPath } from '@/lib/s3';
import { parsePeerArtifactPath } from '@/lib/peer/delivery-state';
import { peerSupportsObjectCheck } from '@/lib/peer/features';
import { eq } from 'drizzle-orm';
import * as path from 'path';
import { normalizeS3Prefix } from './destination';
import { toS3ProfileConfig } from './destination-prep';
import { expandLocalPath } from './local-paths';

type ServerRow = typeof servers.$inferSelect;
type S3ProfileRow = typeof s3Profiles.$inferSelect;
type PeerRow = typeof peers.$inferSelect;

export type DedupVerifyConfig = {
  id: string;
  destinationKind?: string | null;
  destinationPath: string;
  enableDedup?: boolean | null;
  destinationPeerId?: string | null;
  destinationServer?: ServerRow | null;
  destinationS3Profile?: S3ProfileRow | null;
  destinationPeer?: PeerRow | null;
};

export type DedupVerifyHistoryRow = {
  id?: string | null;
  artifactPath?: string | null;
  artifactSha256?: string | null;
  configSnapshot?: string | null;
  status?: string | null;
  artifactRemoved?: boolean | null;
};

export type BackupDedupVerifyResponse = {
  supported: boolean;
  reason?: string;
  destinationKind: string;
  readData: boolean;
  checkedAt: string;
  /** Manifests under the destination base that were checked against history. */
  expectedManifests: number;
  /** Dedup history runs whose artifact lives outside the current destination base. */
  ignoredHistoryRuns: number;
  result: DedupVerifyResult | null;
};

export type ExpectedManifestMap = {
  expected: Map<string, string>;
  /** Manifest rel path → live history row ids pointing at it. */
  historyIdsByRelPath: Map<string, string[]>;
  /** Live successful dedup runs found in history (under the destination base or not). */
  dedupRows: number;
  /** Dedup runs whose artifact is outside the current destination base or unparsable. */
  ignoredRows: number;
};

function isDedupSnapshot(snapshotJson: string | null | undefined): boolean {
  if (!snapshotJson) return false;
  try {
    const snapshot = JSON.parse(snapshotJson) as { enableDedup?: unknown };
    return snapshot?.enableDedup === true;
  } catch {
    return false;
  }
}

function normalizePosix(value: string): string {
  return value.replace(/\/+/g, '/');
}

/**
 * Build the rel-path → manifest sha256 map for the live successful dedup runs
 * whose artifacts are under the current destination base. Pure (unit-testable).
 */
export function buildExpectedManifestMap(
  destinationKind: string,
  destinationPath: string,
  options: {
    bucket?: string | null;
    /** Peer destination id; other peers' artifacts are ignored. */
    peerId?: string | null;
    rows: readonly DedupVerifyHistoryRow[];
  }
): ExpectedManifestMap {
  const expected = new Map<string, string>();
  const historyIdsByRelPath = new Map<string, string[]>();
  let dedupRows = 0;
  let ignoredRows = 0;

  for (const row of options.rows) {
    if (row.status !== 'success' || row.artifactRemoved === true) continue;
    if (!isDedupSnapshot(row.configSnapshot)) continue;
    if (!row.artifactPath || !row.artifactSha256) continue;
    dedupRows += 1;
    const baseName = row.artifactPath.split(/[\\/]/).filter(Boolean).pop() || '';
    if (!isChunkManifestName(baseName)) {
      ignoredRows += 1;
      continue;
    }
    let relPath: string | null = null;
    if (destinationKind === 'local') {
      const base = expandLocalPath(destinationPath);
      const artifact = path.resolve(row.artifactPath);
      const rel = path.relative(base, artifact);
      if (
        rel &&
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      ) {
        relPath = rel.split(path.sep).join('/');
      }
    } else if (destinationKind === 'server') {
      const base = destinationPath.replace(/\/+$/, '') || '/';
      const artifact = normalizePosix(row.artifactPath);
      if (base === '/') {
        if (artifact.startsWith('/') && !artifact.startsWith('//')) {
          relPath = artifact.slice(1);
        }
      } else if (artifact.startsWith(`${base}/`)) {
        relPath = artifact.slice(base.length + 1);
      }
    } else if (destinationKind === 's3') {
      const parsed = parseS3ArtifactPath(row.artifactPath);
      if (parsed && (!options.bucket || parsed.bucket === options.bucket)) {
        const base = normalizeS3Prefix(destinationPath);
        const key = normalizeS3Prefix(parsed.key);
        if (!base) {
          relPath = key;
        } else if (key.startsWith(`${base}/`)) {
          relPath = key.slice(base.length + 1);
        }
      }
    } else if (destinationKind === 'peer') {
      const parsed = parsePeerArtifactPath(row.artifactPath);
      if (parsed && (!options.peerId || parsed.peerId === options.peerId)) {
        const base = normalizeS3Prefix(destinationPath);
        const key = normalizeS3Prefix(parsed.objectKey);
        if (!base) {
          relPath = key;
        } else if (base === '/') {
          relPath = key;
        } else if (key.startsWith(`${base}/`)) {
          relPath = key.slice(base.length + 1);
        }
      }
    }
    if (!relPath) {
      ignoredRows += 1;
      continue;
    }
    try {
      assertSafeManifestRelPath(relPath);
    } catch {
      ignoredRows += 1;
      continue;
    }
    const sha = row.artifactSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      ignoredRows += 1;
      continue;
    }
    expected.set(relPath, sha);
    if (row.id) {
      const ids = historyIdsByRelPath.get(relPath) ?? [];
      if (!ids.includes(row.id)) ids.push(row.id);
      historyIdsByRelPath.set(relPath, ids);
    }
  }

  return { expected, historyIdsByRelPath, dedupRows, ignoredRows };
}

function normalizeServer(row: ServerRow) {
  return {
    ...row,
    password: row.password || null,
    privateKey: row.privateKey || null,
    sshKeyId: row.sshKeyId || null,
    systemKeyPath: row.systemKeyPath || null,
  };
}

export type OpenedVerifyStore = {
  store: ChunkStore;
  dispose: () => Promise<void>;
};

/**
 * Open the chunk store for a backup's deduplicated destination (local, SSH or
 * S3). Shared by verification and repair jobs.
 */
export async function openVerifyStore(
  config: DedupVerifyConfig,
  destinationKind: string,
  signal?: AbortSignal
): Promise<OpenedVerifyStore> {
  let ssh: SshSession | null = null;
  let cleanupIdentity: (() => Promise<void>) | undefined;
  let store: ChunkStore | null = null;
  const dispose = async (): Promise<void> => {
    await store?.dispose?.().catch(() => {});
    await cleanupIdentity?.().catch(() => {});
    ssh?.dispose();
  };

  try {
    if (destinationKind === 'local') {
      const baseDir = expandLocalPath(config.destinationPath);
      store = createLocalChunkStore({ baseDir });
      return { store, dispose };
    }
    if (destinationKind === 'server') {
      const row = config.destinationServer;
      if (!row) throw new Error('Destination server is missing');
      const server = normalizeServer(row);
      ssh = await connectToServer(server, { signal });
      const privateKey = await resolvePrivateKeyForServer(server);
      const identity = await writeTemporarySshIdentityFile(privateKey);
      cleanupIdentity = identity.cleanup;
      const basePath = config.destinationPath.replace(/\/+$/, '') || '/';
      store = createIndexCachedChunkStore(
        createSshChunkStore({
          session: ssh,
          basePath,
          commandTarget: {
            username: server.username,
            host: server.host,
            port: server.port,
            identityKeyPath: identity.path,
          },
        }),
        {
          configId: config.id,
          identity: {
            kind: 'ssh',
            serverId: server.id,
            host: server.host,
            port: server.port,
            basePath,
          },
        }
      );
      return { store, dispose };
    }
    if (destinationKind === 's3') {
      const row = config.destinationS3Profile;
      if (!row) throw new Error('Destination S3 profile is missing');
      const profile = toS3ProfileConfig(row);
      const basePrefix = normalizeS3Prefix(config.destinationPath);
      store = createIndexCachedChunkStore(
        createS3ChunkStore({ profile, prefix: basePrefix }),
        {
          configId: config.id,
          identity: {
            kind: 's3',
            endpoint: profile.endpoint,
            region: profile.region,
            bucket: profile.bucket,
            prefix: basePrefix,
          },
        }
      );
      return { store, dispose };
    }
    throw new Error(`Unsupported destination kind for verification: ${destinationKind}`);
  } catch (error) {
    await dispose();
    throw error;
  }
}

export type DedupVerifySupport =
  | {
      supported: true;
      destinationKind: string;
      mapping: ExpectedManifestMap;
    }
  | {
      supported: false;
      reason: string;
      destinationKind: string;
      mapping: ExpectedManifestMap;
    };

/**
 * Load live history rows for the config, map them to manifests and report
 * whether verification is available. Pure read: no destination access.
 */
export async function prepareDedupVerify(
  config: DedupVerifyConfig
): Promise<DedupVerifySupport> {
  const destinationKind = config.destinationKind || 'local';
  const historyRows = await db
    .select({
      id: backupHistory.id,
      artifactPath: backupHistory.artifactPath,
      artifactSha256: backupHistory.artifactSha256,
      configSnapshot: backupHistory.configSnapshot,
      status: backupHistory.status,
      artifactRemoved: backupHistory.artifactRemoved,
    })
    .from(backupHistory)
    .where(eq(backupHistory.configId, config.id));

  const mapping = buildExpectedManifestMap(destinationKind, config.destinationPath, {
    bucket: config.destinationS3Profile?.bucket ?? null,
    peerId: config.destinationPeer?.id ?? config.destinationPeerId ?? null,
    rows: historyRows,
  });

  if (!config.enableDedup && mapping.dedupRows === 0) {
    return {
      supported: false,
      reason: 'This backup does not use deduplicated storage.',
      destinationKind,
      mapping,
    };
  }
  if (mapping.expected.size === 0 && mapping.ignoredRows > 0) {
    return {
      supported: false,
      reason: `${mapping.ignoredRows} deduplicated run(s) exist in history, but none of their artifacts are under the current destination (${config.destinationPath}). Check the old destination or update the backup's destination path.`,
      destinationKind,
      mapping,
    };
  }
  if (destinationKind === 'peer') {
    const peer = config.destinationPeer;
    if (!peer) {
      return {
        supported: false,
        reason: 'Bro Space peer destination is missing; edit the backup and pick your friend again.',
        destinationKind,
        mapping,
      };
    }
    if (peer.transport !== 'direct' && !peerSupportsObjectCheck(peer)) {
      return {
        supported: false,
        reason:
          "Your friend's app does not support integrity checks yet. Update your friend's app and try again.",
        destinationKind,
        mapping,
      };
    }
    return { supported: true, destinationKind, mapping };
  }
  if (
    destinationKind !== 'local' &&
    destinationKind !== 'server' &&
    destinationKind !== 's3'
  ) {
    return {
      supported: false,
      reason: `Verification is not available for ${destinationKind} destination kind.`,
      destinationKind,
      mapping,
    };
  }
  return { supported: true, destinationKind, mapping };
}

export type RunBackupDedupVerifyOptions = {
  readData?: boolean;
  /** Packs an earlier check found damaged: always read, even by a quick check. */
  recheckPacks?: readonly string[];
  signal?: AbortSignal;
  onProgress?: (progress: DedupVerifyProgress) => void;
  /** Test seam: override the opened chunk store. */
  store?: ChunkStore;
};

export type RunBackupDedupVerifyOutcome = {
  response: BackupDedupVerifyResponse;
  mapping: ExpectedManifestMap;
};

/**
 * Run one verification pass over a backup's deduplicated destination store and
 * return both the response and the history mapping used for that pass. Never
 * writes to the destination (remote index/manifest caches may self-heal).
 */
export async function runBackupDedupVerify(
  config: DedupVerifyConfig,
  options: RunBackupDedupVerifyOptions = {}
): Promise<RunBackupDedupVerifyOutcome> {
  const readData = options.readData === true;
  const checkedAt = new Date().toISOString();
  const support = await prepareDedupVerify(config);
  const { destinationKind, mapping } = support;

  if (!support.supported) {
    return {
      mapping,
      response: {
        supported: false,
        reason: support.reason,
        destinationKind,
        readData,
        checkedAt,
        expectedManifests: mapping.expected.size,
        ignoredHistoryRuns: mapping.ignoredRows,
        result: null,
      },
    };
  }

  const opened: OpenedVerifyStore = options.store
    ? { store: options.store, dispose: async () => {} }
    : await openVerifyStore(config, destinationKind, options.signal);
  try {
    const result = await verifyChunkStore({
      store: opened.store,
      identities: () => requireDecryptIdentities(),
      readData,
      recheckPacks: options.recheckPacks,
      expectedManifests: mapping.expected,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    return {
      mapping,
      response: {
        supported: true,
        destinationKind,
        readData,
        checkedAt,
        expectedManifests: mapping.expected.size,
        ignoredHistoryRuns: mapping.ignoredRows,
        result,
      },
    };
  } finally {
    await opened.dispose();
  }
}

/**
 * Verify a backup's deduplicated destination store. Never writes to the
 * destination (remote index/manifest caches may self-heal).
 */
export async function verifyBackupDedup(
  config: DedupVerifyConfig,
  options: { readData?: boolean; signal?: AbortSignal } = {}
): Promise<BackupDedupVerifyResponse> {
  const outcome = await runBackupDedupVerify(config, options);
  return outcome.response;
}
