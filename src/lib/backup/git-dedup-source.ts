/**
 * Deduplicated Git mirror backups without a staged archive.
 *
 * The persistent bare mirror is updated and then listed and streamed as tar
 * members (`tar-member-fastcdc-v1`) through the incremental producer, all while
 * the per-URL mirror lock is held: the mirror is shared by every config that
 * backs up the same URL, so nothing may fetch/repack/remove it while it is
 * read. Unchanged files (old packfiles stay stable thanks to the geometric
 * repack) are reused from the catalog without being read. The source runs in
 * strict mode: a file that vanishes or changes while it is read fails the run
 * instead of being omitted or padded, which would corrupt the mirror backup.
 *
 * The mirror directory is internal instance data (never a user-supplied path),
 * so the user-facing local-source path guards do not apply here; this module
 * only ever reads the directory returned by `withUpdatedGitMirror`.
 */
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { DedupCatalogLocationOptions } from '@/lib/dedup/catalog';
import type { ArtifactInspection } from '@/lib/backup/artifact-inspect';
import {
  gitMirrorArchiveName,
  withUpdatedGitMirror,
  type GitMirrorSourceOptions,
} from '@/lib/git/mirror';
import { packGitMirrorTar } from '@/lib/git/mirror-tar';
import type { DedupLandingMembersFactory } from './dedup-landing';
import { createIncrementalPathProducer } from './incremental-dedup-path';
import {
  createLocalPathSourceAdapter,
  IncrementalSourceFallbackError,
  StrictSourceChangedError,
} from './incremental-path-source';

/** Catalog source kind for Git mirrors (identity = kind + mirror directory). */
export const GIT_DEDUP_CATALOG_SOURCE_KIND = 'git';

export type GitDedupLandInput =
  | { kind: 'members'; members: DedupLandingMembersFactory; archiveName: string }
  | {
      /** Fallback when the mirror cannot be listed (e.g. a non-UTF-8 ref name). */
      kind: 'file';
      localFilePath: string;
      archiveName: string;
      inspection: ArtifactInspection;
    };

export type LandGitMirrorDedupResult<T> = {
  landed: T;
  archiveName: string;
  refCount: number;
  mirrorLog: string;
  /** Extra run-log lines (fallback reason, catalog write warning). */
  logLines: string[];
  /** True when the members path was used (false = staged archive fallback). */
  incremental: boolean;
  /** Self-test/hash of the staged archive (fallback only). */
  inspection: ArtifactInspection | null;
};

function isStrictChange(error: unknown): boolean {
  if (error instanceof StrictSourceChangedError) return true;
  return error instanceof Error && error.message.startsWith('Incremental source (strict):');
}

export async function landGitMirrorDedup<T>(
  options: GitMirrorSourceOptions & {
    archiveBaseName: string;
    configId: string;
    /** `incrementalDestinationKey(config)`. */
    destinationKey: string;
    catalog?: DedupCatalogLocationOptions;
    land: (input: GitDedupLandInput) => Promise<T>;
  }
): Promise<LandGitMirrorDedupResult<T>> {
  const archiveName = gitMirrorArchiveName(options.archiveBaseName);
  const signal = options.signal;
  let fallbackTmpDir: string | null = null;
  try {
    const outcome = await withUpdatedGitMirror(options, async (mirror) => {
      const adapter = createLocalPathSourceAdapter({
        rootPath: mirror.mirrorDir,
        strict: true,
      });
      let listing: Awaited<ReturnType<typeof adapter.list>> | null = null;
      let fallbackReason = '';
      try {
        listing = await adapter.list({ excludePatterns: [], signal });
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof IncrementalSourceFallbackError)) throw error;
        fallbackReason = error.reason;
      }
      signal?.throwIfAborted();

      if (!listing) {
        // Rare (e.g. a ref name that is not valid UTF-8): stage the classic
        // archive, still under the mirror lock.
        fallbackTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lazybackup-git-'));
        const localFilePath = path.join(fallbackTmpDir, archiveName);
        const inspection = await packGitMirrorTar({
          mirrorDir: mirror.mirrorDir,
          outputPath: localFilePath,
          archiveName,
          signal,
        });
        signal?.throwIfAborted();
        const landed = await options.land({
          kind: 'file',
          localFilePath,
          archiveName,
          inspection,
        });
        return {
          mirror,
          landed,
          inspection,
          commitCatalog: null,
          fallbackLog: `Incremental source listing unavailable: ${fallbackReason}; using full transfer`,
        };
      }

      const producer = createIncrementalPathProducer({
        configId: options.configId,
        rootName: path.basename(mirror.mirrorDir),
        destinationKey: options.destinationKey,
        adapter,
        listing,
        excludePatterns: [],
        sourceKind: GIT_DEDUP_CATALOG_SOURCE_KIND,
        sourceServerId: null,
        sourcePath: mirror.mirrorDir,
        catalog: options.catalog,
        strict: true,
      });
      const landed = await options.land({
        kind: 'members',
        members: producer.factory,
        archiveName,
      });
      return {
        mirror,
        landed,
        inspection: null,
        commitCatalog: producer.commitCatalog,
        fallbackLog: '',
      };
    });

    const logLines: string[] = [];
    if (outcome.fallbackLog) logLines.push(outcome.fallbackLog);
    if (outcome.commitCatalog) {
      const warning = await outcome.commitCatalog().catch(
        (error: unknown) =>
          `Incremental catalog write failed: ${error instanceof Error ? error.message : String(error)}`
      );
      if (warning) logLines.push(warning);
    }
    return {
      landed: outcome.landed,
      archiveName,
      refCount: outcome.mirror.refCount,
      mirrorLog: outcome.mirror.mirrorLog,
      logLines,
      incremental: outcome.commitCatalog !== null,
      inspection: outcome.inspection,
    };
  } catch (error) {
    if (!signal?.aborted && isStrictChange(error)) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Git mirror changed while it was being backed up: ${message}`);
    }
    throw error;
  } finally {
    if (fallbackTmpDir) {
      await fs.rm(fallbackTmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
