/**
 * Verification and repair jobs for deduplicated storage (`verify_runs`).
 *
 * Modeled on `restore-runs.ts` / `restore-control.ts`:
 * - jobs run in-process with an AbortController registered on globalThis bound
 *   to the verify run id;
 * - the row is always finished in a `finally` path and recording failures never
 *   leave the in-process locks taken;
 * - verification does NOT block backups (it waits and redoes its metadata pass
 *   if a backup of the same config ran during the check);
 * - damage found by a deep check stays pending until a repair or a clean read:
 *   later quick checks read those packs again, so the latest finished run always
 *   describes everything that is known to be damaged;
 * - repair is exclusive (`beginStoreRepair` in `concurrent-run.ts`).
 */
import { db } from '@/lib/db';
import { backupConfigs, backupHistory, verifyRuns } from '@/lib/db/schema';
import {
  repairChunkStore,
  type DedupVerifyIssue,
  type DedupVerifyProgress,
  type DedupVerifyResult,
  type RepairChunkStoreResult,
} from '@/lib/dedup';
import { requireDecryptIdentities, requireEncryptRecipients } from '@/lib/crypto/keys';
import {
  notifyRestoreTestFailure,
  notifyStaleScheduledVerificationFailure,
  notifyVerifyProblems,
  extractVerifyPayload,
} from '@/lib/notify/verify-alert';
import { and, desc, eq, gt, gte, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import type { ExpectedManifestMap } from './dedup-verify';
import { classifyRestoreTestInfrastructureError } from './restore-test/errors';
import type { RestoreTestResultPayload } from './restore-test/types';
import {
  isRestoreTestResult,
  RestoreTestRequestError,
  RestoreTestUnavailableError,
} from './restore-test/types';
import type { runRestoreTest } from './restore-test/runner';
import {
  openVerifyStore,
  prepareDedupVerify,
  runBackupDedupVerify,
  type BackupDedupVerifyResponse,
  type DedupVerifyConfig,
} from './dedup-verify';
import {
  applyPeerCheckOutcomes,
  buildPeerCatalogSnapshot,
  outcomesForSkippedPeerIssues,
  preparePeerVerify,
  repairPeerDedupStore,
  runDirectPeerChecks,
  type PeerCheckOutcome,
  type PeerVerifyPrepared,
} from './verify-peer';
import {
  countPendingPeerChecks,
  deletePeerChecksForRun,
  insertPeerChecks,
  loadPeerChecksForRun,
  type NewPeerCheck,
} from '@/lib/peer/checks';
import {
  beginRestoreTest,
  beginStoreRepair,
  findActiveRunningEntry,
} from './concurrent-run';
import { capLogOutput, LOG_OUTPUT_MAX_CHARS } from './log-cap';
import {
  BackupCancelledError,
  RUN_CANCELLED_BY_USER_MESSAGE,
  cancellationErrorFromSignal,
} from './run-control';
import { serializeArtifactDamage, parseArtifactDamage } from './artifact-damage';

export type VerifyRunRow = typeof verifyRuns.$inferSelect;
export type VerifyRunKind = VerifyRunRow['kind'];
export type VerifyRunStatus = VerifyRunRow['status'];

export const VERIFY_TRIGGER_SESSION = 'session';
export const VERIFY_TRIGGER_MCP = 'mcp';
export const VERIFY_TRIGGER_SCHEDULE = 'schedule';
export const VERIFY_TRIGGER_AFTER_RUN = 'after-run';
export const RESTORE_TEST_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const RESTORE_TEST_TIMEOUT_MESSAGE = 'Restore test exceeded its time limit of 2 hours';

export const INTERRUPTED_VERIFY_MESSAGE =
  'Interrupted: LazyBackup restarted while this verification was in progress.';
export const VERIFY_KEPT_RUNNING_MESSAGE =
  'Verification failed: the backup kept running during the check.';
export const MAX_CONCURRENT_VERIFY_JOBS = 2;
const BACKUP_IDLE_POLL_MS = 1000;

export type VerifyConfig = DedupVerifyConfig & { name?: string | null };

export type VerifyResultPayload = DedupVerifyResult & {
  destinationKind: string;
  checkedAt: string;
  expectedManifests: number;
  ignoredHistoryRuns: number;
};

export type RepairResultPayload = {
  repair: RepairChunkStoreResult & {
    reuploadedIndexes?: string[];
    reuploadedManifests?: string[];
  };
  verify: VerifyResultPayload;
};

export type VerifyRunResult = VerifyResultPayload | RepairResultPayload;
export type StoredVerifyResult = VerifyRunResult | RestoreTestResultPayload;

export type VerifyRunView = Omit<VerifyRunRow, 'result'> & {
  result: StoredVerifyResult | null;
  progress?: DedupVerifyProgress | null;
  livePhase?: string | null;
  liveLog?: boolean;
};

export type RunningVerifySnapshot = {
  id: string;
  configId: string;
  kind: VerifyRunKind;
  readData: boolean;
  status: 'running' | 'waiting';
  triggeredBy: string | null;
  startTime: Date;
  progress: DedupVerifyProgress | null;
  phase: string | null;
};

export type VerifyJobHandle = {
  id: string;
  done: Promise<VerifyRunView>;
};

export class VerifyJobError extends Error {
  readonly status: number;
  readonly statusCode: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'VerifyJobError';
    this.status = status;
    this.statusCode = status;
  }
}

/** Another verify/repair job of this config is already running (409). */
export class VerifyAlreadyRunningError extends VerifyJobError {
  readonly verifyId: string;

  constructor(verifyId: string) {
    super(`A verification or repair of this backup is already running (${verifyId})`, 409);
    this.name = 'VerifyAlreadyRunningError';
    this.verifyId = verifyId;
  }
}

/** Manual verify refused while a backup of the config is running (409). */
export class VerifyBackupRunningError extends VerifyJobError {
  readonly historyId: string;

  constructor(historyId: string) {
    super(`Cannot verify while a backup of this configuration is running (history ${historyId})`, 409);
    this.name = 'VerifyBackupRunningError';
    this.historyId = historyId;
  }
}

/** Verification is not available for this config/destination (400). */
export class DedupVerifyUnsupportedError extends VerifyJobError {
  constructor(reason: string) {
    super(reason, 400);
    this.name = 'DedupVerifyUnsupportedError';
  }
}

/** No finished verify with repairable damage (409). */
export class RepairNotAvailableError extends VerifyJobError {
  constructor(message: string) {
    super(message, 409);
    this.name = 'RepairNotAvailableError';
  }
}

export function verifyTriggeredBy(auth: {
  via?: string | null;
  apiToken?: { name?: string | null } | null;
}): string {
  if (auth.via === 'bearer') {
    return auth.apiToken?.name?.trim() || 'api token';
  }
  return VERIFY_TRIGGER_SESSION;
}

type VerifyJobEntry = {
  id: string;
  configId: string;
  kind: VerifyRunKind;
  readData: boolean;
  triggeredBy: string | null;
  controller: AbortController;
  startedAt: Date;
  token: symbol;
  progress: DedupVerifyProgress | null;
  phase: string | null;
  log: string;
  releaseRepair?: () => void;
  releaseRestoreTest?: () => void;
};

type GlobalWithVerifyJobs = typeof globalThis & {
  __lazybackupVerifyJobs?: Map<string, VerifyJobEntry>;
};

function jobRegistry(): Map<string, VerifyJobEntry> {
  const g = globalThis as GlobalWithVerifyJobs;
  if (!g.__lazybackupVerifyJobs) {
    g.__lazybackupVerifyJobs = new Map<string, VerifyJobEntry>();
  }
  return g.__lazybackupVerifyJobs;
}

function activeEntryByConfig(configId: string): VerifyJobEntry | null {
  return jobRegistry().get(configId) ?? null;
}

function activeEntryById(id: string): VerifyJobEntry | null {
  for (const entry of jobRegistry().values()) {
    if (entry.id === id) return entry;
  }
  return null;
}

function reserveEntry(input: {
  id: string;
  configId: string;
  kind: VerifyRunKind;
  readData: boolean;
  triggeredBy: string | null;
}): VerifyJobEntry {
  const registry = jobRegistry();
  const existing = registry.get(input.configId);
  if (existing) {
    throw new VerifyAlreadyRunningError(existing.id);
  }
  const entry: VerifyJobEntry = {
    ...input,
    controller: new AbortController(),
    startedAt: new Date(),
    token: Symbol(input.id),
    progress: null,
    phase: 'starting',
    log: '',
  };
  registry.set(input.configId, entry);
  return entry;
}

function releaseEntry(entry: VerifyJobEntry): void {
  const registry = jobRegistry();
  if (registry.get(entry.configId)?.token === entry.token) {
    registry.delete(entry.configId);
  }
}

/** Active job count in this process (scheduler concurrency cap). */
export function activeVerifyJobCount(): number {
  return jobRegistry().size;
}

/** Active restore-test jobs in this process (scheduler cap: one at a time). */
export function activeRestoreTestJobCount(): number {
  let count = 0;
  for (const entry of jobRegistry().values()) {
    if (entry.kind === 'restore_test') count += 1;
  }
  return count;
}

/** Test helper: abort and drop every in-process job registration. */
export function resetVerifyJobsForTests(): void {
  for (const entry of jobRegistry().values()) {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new BackupCancelledError('user'));
    }
  }
  jobRegistry().clear();
}

/** Abort a running verify/repair job. False when not active in this process. */
export function cancelVerifyRun(id: string): boolean {
  const entry = activeEntryById(id);
  if (!entry) return false;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new BackupCancelledError('user'));
  }
  return true;
}

/** True when this verification/repair id is active in this process. */
export function isVerifyRunActive(id: string): boolean {
  return activeEntryById(id) !== null;
}

export type LoadVerifyConfigRow = VerifyConfig & {
  id: string;
  name: string;
  enabled: boolean;
  sourceType?: string | null;
  restoreTestIntervalDays?: number | null;
  restoreTestImage?: string | null;
};

/** Load a backup config with the destination relations verification needs. */
export async function loadVerifyConfig(id: string): Promise<LoadVerifyConfigRow | null> {
  const config = await db.query.backupConfigs.findFirst({
    where: eq(backupConfigs.id, id),
    with: {
      destinationServer: true,
      destinationS3Profile: true,
      destinationPeer: true,
    },
  });
  return (config as LoadVerifyConfigRow | undefined) ?? null;
}

async function findRunningBackup(configId: string) {
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, configId),
      eq(backupHistory.status, 'running')
    ),
    columns: { id: true, status: true, startTime: true },
  });
  return findActiveRunningEntry(rows);
}

async function hasBackupActivity(configId: string, since: Date): Promise<boolean> {
  const sinceMs = Math.floor(since.getTime() / 1000) * 1000;
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, configId),
      or(
        eq(backupHistory.status, 'running'),
        gte(backupHistory.startTime, new Date(sinceMs)),
        // Strictly later second: a backup that finished just before the job
        // started (e.g. the after-run trigger) shares the start second.
        gt(backupHistory.endTime, new Date(sinceMs))
      )
    ),
    columns: { id: true, status: true, startTime: true },
  });
  if (findActiveRunningEntry(rows)) return true;
  return rows.some((row) => new Date(row.startTime).getTime() >= sinceMs);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

async function waitForBackupIdle(configId: string, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const active = await findRunningBackup(configId);
    if (!active) break;
    await sleepAbortable(BACKUP_IDLE_POLL_MS, signal);
  }
  // History times have one-second precision: a short run that started and ended
  // in this second would count as active in every retry made within it.
  await sleepAbortable(1000 - (Date.now() % 1000), signal);
}

function hasTransientMetadataErrors(issues: readonly DedupVerifyIssue[]): boolean {
  return issues.some(
    (issue) =>
      issue.severity === 'error' &&
      (issue.code === 'chunk-missing' ||
        issue.code === 'index-invalid' ||
        issue.code.startsWith('manifest-'))
  );
}

function appendCapped(current: string, text: string): string {
  if (!text) return current;
  const next = current + text;
  if (next.length <= LOG_OUTPUT_MAX_CHARS) return next;
  return next.slice(-LOG_OUTPUT_MAX_CHARS);
}

function toVerifyResultPayload(response: BackupDedupVerifyResponse): VerifyResultPayload {
  if (!response.result) {
    throw new Error(response.reason || 'Verification produced no result');
  }
  return {
    destinationKind: response.destinationKind,
    checkedAt: response.checkedAt,
    expectedManifests: response.expectedManifests,
    ignoredHistoryRuns: response.ignoredHistoryRuns,
    ...response.result,
  };
}

export function parseStoredVerifyResult(raw: string | null | undefined): StoredVerifyResult | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as StoredVerifyResult;
  } catch {
    return null;
  }
}

// --- Database row helpers (recording never breaks a job) -------------------

async function recordQuietly(action: () => Promise<void>, what: string): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.error(`Could not record verification ${what}:`, error);
  }
}

async function createVerifyRunRow(entry: VerifyJobEntry): Promise<void> {
  await db.insert(verifyRuns).values({
    id: entry.id,
    configId: entry.configId,
    kind: entry.kind,
    readData: entry.readData,
    startTime: entry.startedAt,
    status: 'running',
    triggeredBy: entry.triggeredBy,
  });
}

async function finishVerifyRunRow(
  id: string,
  outcome: {
    status: VerifyRunStatus;
    errorMessage?: string | null;
    result?: StoredVerifyResult | null;
    logOutput?: string | null;
    endTime: Date;
  }
): Promise<void> {
  await db
    .update(verifyRuns)
    .set({
      status: outcome.status,
      endTime: outcome.endTime,
      errorMessage: outcome.errorMessage ?? null,
      result: outcome.result ? JSON.stringify(outcome.result) : null,
      logOutput: capLogOutput(outcome.logOutput) ?? null,
    })
    .where(eq(verifyRuns.id, id));
}

// --- artifact_damage sync --------------------------------------------------

/** `damage.manifests` entry lookup by rel path. */
function buildDamageMap(payload: VerifyResultPayload): Map<
  string,
  { missingChunks: number; damagedChunks: number }
> {
  const map = new Map<string, { missingChunks: number; damagedChunks: number }>();
  for (const entry of payload.damage?.manifests ?? []) {
    map.set(entry.relPath, {
      missingChunks: entry.missingChunks,
      damagedChunks: entry.damagedChunks,
    });
  }
  return map;
}

/**
 * Sync `backup_history.artifact_damage` for the config's mapped live rows:
 * manifests in `damage.manifests` are marked with the counts and run id; the
 * rest are cleared. Rows with `damagedChunks` > 0 are only cleared when the
 * check read every pack known to be damaged (`canClearDamaged`).
 */
async function syncArtifactDamage(options: {
  configId: string;
  verifyRunId: string;
  payload: VerifyResultPayload;
  mapping: ExpectedManifestMap;
  canClearDamaged: boolean;
  detectedAt: string;
}): Promise<void> {
  const mappedIds: string[] = [];
  for (const ids of options.mapping.historyIdsByRelPath.values()) {
    for (const id of ids) {
      if (!mappedIds.includes(id)) mappedIds.push(id);
    }
  }
  if (mappedIds.length === 0) return;

  const currentRows = await db
    .select({ id: backupHistory.id, artifactDamage: backupHistory.artifactDamage })
    .from(backupHistory)
    .where(inArray(backupHistory.id, mappedIds));
  const current = new Map(currentRows.map((row) => [row.id, row.artifactDamage]));
  const damaged = buildDamageMap(options.payload);

  const updates: Array<{ id: string; value: string | null }> = [];
  for (const [relPath, ids] of options.mapping.historyIdsByRelPath) {
    const manifestDamage = damaged.get(relPath);
    for (const id of ids) {
      if (!current.has(id)) continue;
      if (manifestDamage) {
        const value = serializeArtifactDamage({
          missingChunks: manifestDamage.missingChunks,
          damagedChunks: manifestDamage.damagedChunks,
          verifyRunId: options.verifyRunId,
          detectedAt: options.detectedAt,
        });
        if (current.get(id) !== value) updates.push({ id, value });
        continue;
      }
      const existingRaw = current.get(id);
      if (!existingRaw) continue;
      const existing = parseArtifactDamage(existingRaw);
      if (!options.canClearDamaged && (existing?.damagedChunks ?? 0) > 0) {
        continue;
      }
      updates.push({ id, value: null });
    }
  }

  for (const update of updates) {
    await db
      .update(backupHistory)
      .set({ artifactDamage: update.value })
      .where(eq(backupHistory.id, update.id));
  }
}

// --- Job execution ---------------------------------------------------------

type JobOutcome = {
  status: VerifyRunStatus;
  errorMessage: string | null;
  result: StoredVerifyResult | null;
  mapping: ExpectedManifestMap | null;
  /** False when known damage could not be fully re-read, so markers stay. */
  canClearDamaged?: boolean;
  /** True when the waiting row + checks were already persisted atomically. */
  persistedWaiting?: boolean;
  endTime: Date;
};

type LatestKnownDamage = {
  runId: string;
  damage: {
    packs: string[];
    indexes: string[];
    manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
  };
  issues: DedupVerifyIssue[];
  truncated: boolean;
};

function buildPeerPayload(
  prepared: PeerVerifyPrepared,
  result: DedupVerifyResult,
  readData: boolean,
  checkedAt: string = new Date().toISOString()
): VerifyResultPayload {
  return {
    destinationKind: 'peer',
    checkedAt,
    expectedManifests: prepared.snapshot.expectedManifests.size,
    ignoredHistoryRuns: prepared.mapping.ignoredRows,
    ...result,
    readData,
  };
}

/**
 * A check still waiting for the friend. Jobs of this process are covered by the
 * in-memory reservation; `running` rows are ignored on purpose, because one
 * whose final write failed would otherwise block the backup until a restart.
 */
async function findWaitingVerifyRow(configId: string): Promise<string | null> {
  const row = await db.query.verifyRuns.findFirst({
    where: and(
      eq(verifyRuns.configId, configId),
      eq(verifyRuns.status, 'waiting')
    ),
    orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
    columns: { id: true },
  });
  return row?.id ?? null;
}

async function executeVerifyJob(
  entry: VerifyJobEntry,
  config: VerifyConfig
): Promise<JobOutcome> {
  const append = (line: string) => {
    if (!line) return;
    const text = line.endsWith('\n') ? line : `${line}\n`;
    entry.log = appendCapped(entry.log, text);
  };
  append(`Starting ${entry.readData ? 'deep' : 'quick'} verification of the deduplicated store...`);
  const destinationKind = config.destinationKind || 'local';
  const isPeer = destinationKind === 'peer';

  try {
    const pending = await latestKnownDamage(entry.configId);
    let recheckPacks = pending?.damage.packs ?? [];
    let attempts = 0;
    for (;;) {
      entry.controller.signal.throwIfAborted();
      attempts += 1;
      entry.phase = 'metadata';
      entry.progress = null;
      // Activity is judged per attempt, so real damage is still reported when a
      // backup overlapped an earlier attempt.
      const attemptStartedAt = new Date();
      const activityBefore = await hasBackupActivity(entry.configId, attemptStartedAt);
      if (isPeer) {
        const prepared = await preparePeerVerify(config, {
          readData: entry.readData,
          recheckPacks,
          signal: entry.controller.signal,
          onProgress: (progress) => {
            entry.progress = progress;
            entry.phase = progress.phase;
          },
          includeChecks: true,
          filterDelivered: true,
        });
        const metadataPayload = buildPeerPayload(prepared, prepared.metadata, entry.readData);
        const activityAfter =
          activityBefore || (await hasBackupActivity(entry.configId, attemptStartedAt));
        if (activityAfter && hasTransientMetadataErrors(metadataPayload.issues)) {
          if (attempts >= 3) {
            throw new Error(VERIFY_KEPT_RUNNING_MESSAGE);
          }
          append(
            `A backup run of this backup was active during verification; waiting for it to finish and redoing the check (attempt ${attempts} of 3).`
          );
          recheckPacks = [...new Set([...recheckPacks, ...metadataPayload.damage.packs])];
          entry.phase = 'waiting for backup';
          await waitForBackupIdle(entry.configId, entry.controller.signal);
          entry.controller.signal.throwIfAborted();
          continue;
        }

        if (prepared.peer.transport === 'direct') {
          const result = await runDirectPeerChecks(prepared, {
            readData: entry.readData,
            knownDamagedPacks: recheckPacks,
            signal: entry.controller.signal,
          });
          const payload = buildPeerPayload(prepared, result, entry.readData);
          entry.progress = null;
          append(
            payload.ok
              ? 'Verification finished: OK.'
              : `Verification finished: ${payload.errorCount} problem(s) found.`
          );
          return {
            status: payload.ok ? 'ok' : 'problems',
            errorMessage: null,
            result: payload,
            mapping: prepared.mapping,
            canClearDamaged: entry.readData || pending?.truncated !== true,
            endTime: new Date(),
          };
        }

        if (prepared.checks.length === 0) {
          entry.progress = null;
          append(
            metadataPayload.ok
              ? 'Verification finished: OK.'
              : `Verification finished: ${metadataPayload.errorCount} problem(s) found.`
          );
          return {
            status: metadataPayload.ok ? 'ok' : 'problems',
            errorMessage: null,
            result: metadataPayload,
            mapping: prepared.mapping,
            canClearDamaged: entry.readData || pending?.truncated !== true,
            endTime: new Date(),
          };
        }

        append(
          `Waiting for your friend's app to check ${prepared.checks.length} file(s)...`
        );
        entry.phase = 'waiting for friend';
        entry.progress = null;
        const checks: NewPeerCheck[] = prepared.checks.map((check) => ({
          id: crypto.randomUUID(),
          peerId: prepared.peer.id,
          verifyRunId: entry.id,
          objectKey: check.objectKey,
          expectSize: check.expectSize,
          expectSha256: check.expectSha256,
          hash: check.hash,
        }));
        const logOutput = capLogOutput(entry.log) ?? null;
        await db.transaction(async (tx) => {
          await insertPeerChecks(checks, tx);
          entry.controller.signal.throwIfAborted();
          const updated = await tx
            .update(verifyRuns)
            .set({
              status: 'waiting',
              endTime: null,
              errorMessage: null,
              result: JSON.stringify(metadataPayload),
              logOutput,
            })
            .where(
              and(eq(verifyRuns.id, entry.id), eq(verifyRuns.status, 'running'))
            )
            .returning({ id: verifyRuns.id });
          if (updated.length === 0) {
            throw new Error(
              'Verification was cancelled before the friend check could start'
            );
          }
        });
        return {
          status: 'waiting',
          errorMessage: null,
          result: metadataPayload,
          mapping: prepared.mapping,
          canClearDamaged: false,
          persistedWaiting: true,
          endTime: new Date(),
        };
      }

      const outcome = await runBackupDedupVerify(config, {
        // A redo does not read the whole store again: it refreshes the metadata
        // and reads only the packs already found damaged.
        readData: entry.readData && attempts === 1,
        recheckPacks,
        signal: entry.controller.signal,
        onProgress: (progress) => {
          entry.progress = progress;
          entry.phase = progress.phase;
        },
      });
      if (!outcome.response.supported) {
        throw new Error(
          outcome.response.reason ?? 'Verification is not available for this configuration'
        );
      }
      const payload = {
        ...toVerifyResultPayload(outcome.response),
        readData: entry.readData,
      };
      const activityAfter =
        activityBefore || (await hasBackupActivity(entry.configId, attemptStartedAt));
      if (activityAfter && hasTransientMetadataErrors(payload.issues)) {
        if (attempts >= 3) {
          throw new Error(VERIFY_KEPT_RUNNING_MESSAGE);
        }
        append(
          `A backup run of this backup was active during verification; waiting for it to finish and redoing the check (attempt ${attempts} of 3).`
        );
        recheckPacks = [...new Set([...recheckPacks, ...payload.damage.packs])];
        entry.phase = 'waiting for backup';
        await waitForBackupIdle(entry.configId, entry.controller.signal);
        entry.controller.signal.throwIfAborted();
        continue;
      }
      entry.progress = null;
      append(
        payload.ok
          ? 'Verification finished: OK.'
          : `Verification finished: ${payload.errorCount} problem(s) found.`
      );
      return {
        status: payload.ok ? 'ok' : 'problems',
        errorMessage: null,
        result: payload,
        mapping: outcome.mapping,
        canClearDamaged: entry.readData || pending?.truncated !== true,
        endTime: new Date(),
      };
    }
  } catch (error) {
    const cancellation = cancellationErrorFromSignal(entry.controller.signal);
    const message = cancellation
      ? cancellation.message
      : error instanceof Error
        ? error.message
        : String(error);
    append(
      cancellation
        ? `${RUN_CANCELLED_BY_USER_MESSAGE}. Verification was interrupted.`
        : `Verification failed: ${message}`
    );
    return {
      status: 'failed',
      errorMessage: message,
      result: null,
      mapping: null,
      endTime: new Date(),
    };
  }
}

async function executeRepairJob(
  entry: VerifyJobEntry,
  config: VerifyConfig,
  damage: {
    packs: string[];
    indexes: string[];
    manifests: Array<{ relPath: string; missingChunks: number; damagedChunks: number }>;
  },
  issues: readonly DedupVerifyIssue[]
): Promise<JobOutcome> {
  const append = (line: string) => {
    if (!line) return;
    const text = line.endsWith('\n') ? line : `${line}\n`;
    entry.log = appendCapped(entry.log, text);
  };
  append(
    `Starting storage repair (${damage.packs.length} candidate pack(s), ${damage.indexes.length} candidate index(es), ${damage.manifests.length} candidate manifest(s))...`
  );
  entry.phase = 'repair';

  try {
    const destinationKind = config.destinationKind || 'local';
    if (destinationKind === 'peer') {
      const repair = await repairPeerDedupStore({
        config,
        damage,
        issues,
        signal: entry.controller.signal,
        onLog: (line) => append(line),
      });
      append(
        `Repair finished: ${repair.retiredPacks.length} damaged pack(s) retired, ${repair.retiredIndexes.length} index(es) retired, ${repair.reuploadedIndexes.length} index(es) re-uploaded, ${repair.reuploadedManifests.length} manifest(s) re-uploaded, ${repair.skipped.length} skipped.`
      );
      entry.controller.signal.throwIfAborted();
      entry.phase = 'metadata';
      entry.progress = null;
      const prepared = await preparePeerVerify(config, {
        readData: false,
        signal: entry.controller.signal,
        includeChecks: false,
        onProgress: (progress) => {
          entry.progress = progress;
          entry.phase = progress.phase;
        },
      });
      const skippedObjects = new Set(repair.skipped.map((item) => item.object));
      const skippedOutcomes = outcomesForSkippedPeerIssues(
        issues,
        prepared.snapshot,
        skippedObjects
      );
      const afterRepair =
        skippedOutcomes.length > 0
          ? applyPeerCheckOutcomes(prepared.metadata, prepared.snapshot, skippedOutcomes, {
              readData: false,
              peerName: prepared.peer.name,
            })
          : prepared.metadata;
      const verify = buildPeerPayload(prepared, afterRepair, false);
      entry.progress = null;
      append(
        verify.ok
          ? 'Verification after repair: OK.'
          : `Verification after repair: ${verify.errorCount} problem(s) remain.`
      );
      return {
        status: verify.ok ? 'ok' : 'problems',
        errorMessage: null,
        result: { repair, verify },
        mapping: prepared.mapping,
        canClearDamaged: true,
        endTime: new Date(),
      };
    }

    const opened = await openVerifyStore(config, destinationKind, entry.controller.signal);
    try {
      const repair = await repairChunkStore({
        store: opened.store,
        identities: () => requireDecryptIdentities(),
        recipients: () => requireEncryptRecipients(),
        packIds: damage.packs,
        indexNames: damage.indexes,
        signal: entry.controller.signal,
        onLog: (line) => append(line),
      });
      append(
        `Repair finished: ${repair.retiredPacks.length} damaged pack(s) retired, ${repair.retiredIndexes.length} index(es) retired, ${repair.salvagedChunks} chunk(s) salvaged, ${repair.lostChunks} chunk(s) lost, ${repair.skipped.length} skipped.`
      );
      entry.controller.signal.throwIfAborted();
      entry.phase = 'metadata';
      entry.progress = null;
      const outcome = await runBackupDedupVerify(config, {
        readData: false,
        // Packs the repair had to skip (missing key, read error) stay reported.
        recheckPacks: damage.packs,
        signal: entry.controller.signal,
        onProgress: (progress) => {
          entry.progress = progress;
          entry.phase = progress.phase;
        },
      });
      if (!outcome.response.supported) {
        throw new Error(
          outcome.response.reason ?? 'Verification after repair is not available'
        );
      }
      const verify = toVerifyResultPayload(outcome.response);
      entry.progress = null;
      append(
        verify.ok
          ? 'Verification after repair: OK.'
          : `Verification after repair: ${verify.errorCount} problem(s) remain.`
      );
      return {
        status: verify.ok ? 'ok' : 'problems',
        errorMessage: null,
        result: { repair, verify },
        mapping: outcome.mapping,
        canClearDamaged: true,
        endTime: new Date(),
      };
    } finally {
      await opened.dispose().catch(() => {});
    }
  } catch (error) {
    const cancellation = cancellationErrorFromSignal(entry.controller.signal);
    const message = cancellation
      ? cancellation.message
      : error instanceof Error
        ? error.message
        : String(error);
    append(
      cancellation
        ? `${RUN_CANCELLED_BY_USER_MESSAGE}. Repair was interrupted; the store may be partially repaired.`
        : `Repair failed: ${message}`
    );
    return {
      status: 'failed',
      errorMessage: message,
      result: null,
      mapping: null,
      endTime: new Date(),
    };
  }
}

function fallbackResultPayload(outcome: JobOutcome): VerifyResultPayload | null {
  if (!outcome.result) return null;
  if (isRestoreTestResult(outcome.result)) return null;
  if ('verify' in outcome.result) return outcome.result.verify;
  return outcome.result;
}

async function runJobAndCleanup(
  entry: VerifyJobEntry,
  config: VerifyConfig,
  execute: () => Promise<JobOutcome>
): Promise<VerifyRunView> {
  let outcome: JobOutcome;
  try {
    try {
      outcome = await execute();
    } catch (error) {
      outcome = {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : String(error),
        result: null,
        mapping: null,
        endTime: new Date(),
      };
    }

    if (outcome.status === 'waiting') {
      // The waiting row + pending checks were already persisted atomically by
      // executeVerifyJob; no finish/notify work runs until the friend answers.
      let view: VerifyRunView | null = null;
      try {
        view = await getVerifyRunView(entry.id);
      } catch {
        view = null;
      }
      if (view) return view;
      return {
        id: entry.id,
        configId: entry.configId,
        kind: entry.kind,
        readData: entry.readData,
        startTime: entry.startedAt,
        endTime: null,
        status: 'waiting',
        result: outcome.result,
        errorMessage: null,
        logOutput: capLogOutput(entry.log) ?? null,
        triggeredBy: entry.triggeredBy,
      };
    }

    await recordQuietly(
      () =>
        finishVerifyRunRow(entry.id, {
          status: outcome.status,
          errorMessage: outcome.errorMessage,
          result: outcome.result,
          logOutput: entry.log || null,
          endTime: outcome.endTime,
        }),
      'finish'
    );

    const payload = fallbackResultPayload(outcome);
    if (entry.kind !== 'restore_test' && payload && outcome.mapping) {
      try {
        await syncArtifactDamage({
          configId: entry.configId,
          verifyRunId: entry.id,
          payload,
          mapping: outcome.mapping,
          canClearDamaged: outcome.canClearDamaged === true,
          detectedAt: new Date().toISOString(),
        });
      } catch (error) {
        console.warn('Failed to sync artifact damage flags:', error);
      }
    }

    if (entry.kind === 'restore_test') {
      try {
        const restoreResult =
          outcome.result && isRestoreTestResult(outcome.result)
            ? outcome.result
            : null;
        await notifyRestoreTestFailure({
          verifyRunId: entry.id,
          configId: entry.configId,
          configName: config.name ?? null,
          status: outcome.status,
          result: outcome.result,
          errorMessage: outcome.errorMessage,
          cancelled: restoreResult?.cancelled === true,
          endedAt: outcome.endTime,
        });
      } catch (error) {
        console.warn('Failed to notify restore test failure:', error);
      }
    } else {
      try {
        await notifyVerifyProblems({
          verifyRunId: entry.id,
          configId: entry.configId,
          configName: config.name ?? null,
          readData: entry.readData,
          status: outcome.status,
          result: outcome.result,
          endedAt: outcome.endTime,
        });
      } catch (error) {
        console.warn('Failed to notify verification problems:', error);
      }
      if (entry.kind === 'verify' && outcome.status === 'failed') {
        try {
          await notifyStaleScheduledVerificationFailure({
            verifyRunId: entry.id,
            configId: entry.configId,
            configName: config.name ?? null,
            kind: entry.kind,
            readData: entry.readData,
            triggeredBy: entry.triggeredBy,
            status: outcome.status,
            errorMessage: outcome.errorMessage,
            endedAt: outcome.endTime,
          });
        } catch (error) {
          console.warn('Failed to notify scheduled verification failure:', error);
        }
      }
    }
    let view: VerifyRunView | null = null;
    try {
      view = await getVerifyRunView(entry.id);
    } catch {
      view = null;
    }
    if (view) return view;
    return {
      id: entry.id,
      configId: entry.configId,
      kind: entry.kind,
      readData: entry.readData,
      startTime: entry.startedAt,
      endTime: outcome.endTime,
      status: outcome.status,
      result: outcome.result,
      errorMessage: outcome.errorMessage,
      logOutput: capLogOutput(entry.log) ?? null,
      triggeredBy: entry.triggeredBy,
    };
  } finally {
    releaseEntry(entry);
    try {
      entry.releaseRepair?.();
    } finally {
      entry.releaseRepair = undefined;
    }
    try {
      entry.releaseRestoreTest?.();
    } finally {
      entry.releaseRestoreTest = undefined;
    }
  }
}

export type StartVerifyJobInput = {
  config: VerifyConfig;
  readData?: boolean;
  triggeredBy: string;
  /** API/MCP starts are manual (refused 409 while a backup is running). */
  manual?: boolean;
};

/**
 * Start a verification job. The single-flight reservation is taken
 * synchronously; the row is created before returning and finished in the
 * background. `done` resolves with the finished row view (never rejects for a
 * failed check; status is in the row).
 */
export async function startVerifyJob(input: StartVerifyJobInput): Promise<VerifyJobHandle> {
  const readData = input.readData === true;
  const manual =
    input.manual ?? (input.triggeredBy !== VERIFY_TRIGGER_SCHEDULE &&
      input.triggeredBy !== VERIFY_TRIGGER_AFTER_RUN);
  const entry = reserveEntry({
    id: crypto.randomUUID(),
    configId: input.config.id,
    kind: 'verify',
    readData,
    triggeredBy: input.triggeredBy,
  });

  try {
    const waitingId = await findWaitingVerifyRow(input.config.id);
    if (waitingId) throw new VerifyAlreadyRunningError(waitingId);
    if (manual) {
      const running = await findRunningBackup(input.config.id);
      if (running) throw new VerifyBackupRunningError(running.id);
    }
    const support = await prepareDedupVerify(input.config);
    if (!support.supported) {
      throw new DedupVerifyUnsupportedError(support.reason);
    }
    await recordQuietly(() => createVerifyRunRow(entry), 'start');
  } catch (error) {
    releaseEntry(entry);
    throw error;
  }

  const done = runJobAndCleanup(entry, input.config, () =>
    executeVerifyJob(entry, input.config)
  );
  void done.catch(() => {});
  return { id: entry.id, done };
}

/**
 * Damage reported by the latest finished check or repair. Quick checks re-read
 * the packs listed by the previous run, so nothing older needs to be merged.
 */
async function latestKnownDamage(configId: string): Promise<LatestKnownDamage | null> {
  const row = await db.query.verifyRuns.findFirst({
    where: and(
      eq(verifyRuns.configId, configId),
      eq(verifyRuns.kind, 'verify'),
      inArray(verifyRuns.status, ['ok', 'problems'])
    ),
    orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
    columns: { id: true, result: true },
  });
  if (!row) return null;
  const payload = extractVerifyPayload(parseStoredVerifyResult(row.result)) as {
    damage?: {
      packs?: unknown;
      indexes?: unknown;
      manifests?: unknown;
      truncated?: unknown;
    };
    issues?: unknown;
  } | null;
  const damage = payload?.damage;
  const packs = Array.isArray(damage?.packs)
    ? damage.packs.map((entry) => String(entry))
    : [];
  const indexes = Array.isArray(damage?.indexes)
    ? damage.indexes.map((entry) => String(entry))
    : [];
  const manifests: LatestKnownDamage['damage']['manifests'] = Array.isArray(
    damage?.manifests
  )
    ? damage.manifests
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
        )
        .map((entry) => ({
          relPath: String(entry.relPath ?? ''),
          missingChunks:
            typeof entry.missingChunks === 'number' ? entry.missingChunks : 0,
          damagedChunks:
            typeof entry.damagedChunks === 'number' ? entry.damagedChunks : 0,
        }))
        .filter((entry) => entry.relPath)
    : [];
  const issues = Array.isArray(payload?.issues)
    ? payload.issues
        .filter(
          (issue): issue is DedupVerifyIssue =>
            Boolean(issue) && typeof issue === 'object' && !Array.isArray(issue)
        )
    : [];
  return {
    runId: row.id,
    damage: { packs, indexes, manifests },
    issues,
    truncated: damage?.truncated === true,
  };
}

export type StartRepairJobInput = {
  config: VerifyConfig;
  triggeredBy: string;
};

/**
 * Start a storage repair job. Repair is exclusive: refuses 409 while a backup,
 * restore, linked copy or another repair of the config runs, and when the
 * latest finished verify found no repairable damage.
 */
export async function startRepairJob(input: StartRepairJobInput): Promise<VerifyJobHandle> {
  const entry = reserveEntry({
    id: crypto.randomUUID(),
    configId: input.config.id,
    kind: 'repair',
    readData: false,
    triggeredBy: input.triggeredBy,
  });

  let releaseRepair: (() => void) | null = null;
  try {
    const waitingId = await findWaitingVerifyRow(input.config.id);
    if (waitingId) throw new VerifyAlreadyRunningError(waitingId);
    releaseRepair = await beginStoreRepair(input.config.id, entry.id);
    entry.releaseRepair = releaseRepair;
    const support = await prepareDedupVerify(input.config);
    if (!support.supported) {
      throw new DedupVerifyUnsupportedError(support.reason);
    }
    const latest = await latestKnownDamage(input.config.id);
    if (!latest) {
      throw new RepairNotAvailableError(
        'No finished verification was found for this backup; run a verification first.'
      );
    }
    const destinationKind = input.config.destinationKind || 'local';
    const hasRepairable =
      latest.damage.packs.length > 0 ||
      latest.damage.indexes.length > 0 ||
      latest.issues.some((issue) => issue.code.startsWith('peer-manifest-'));
    if (!hasRepairable) {
      throw new RepairNotAvailableError(
        destinationKind === 'peer'
          ? 'The latest verification found no repairable damage (no damaged packs, indexes or backup records).'
          : 'The latest verification found no repairable damage (no damaged packs or indexes).'
      );
    }
    await recordQuietly(() => createVerifyRunRow(entry), 'start');
    const done = runJobAndCleanup(entry, input.config, () =>
      executeRepairJob(entry, input.config, latest.damage, latest.issues)
    );
    void done.catch(() => {});
    return { id: entry.id, done };
  } catch (error) {
    releaseEntry(entry);
    try {
      releaseRepair?.();
    } catch {
      // ignore
    }
    entry.releaseRepair = undefined;
    throw error;
  }
}

function appendRestoreTestLog(entry: VerifyJobEntry, line: string): void {
  if (!line) return;
  const text = line.endsWith('\n') ? line : `${line}\n`;
  entry.log = appendCapped(entry.log, text);
}

export async function hasBackupChangedSinceRestoreTestStarted(options: {
  configId: string;
  testedHistoryId: string | null;
  startedAt: Date;
}): Promise<boolean> {
  if (options.testedHistoryId) {
    const tested = await db.query.backupHistory.findFirst({
      where: eq(backupHistory.id, options.testedHistoryId),
      columns: { id: true, configId: true, artifactRemoved: true },
    });
    if (
      !tested ||
      tested.configId !== options.configId ||
      tested.artifactRemoved
    ) {
      return true;
    }
  }
  const sinceMs = Math.floor(options.startedAt.getTime() / 1000) * 1000;
  const rows = await db.query.backupHistory.findMany({
    where: and(
      eq(backupHistory.configId, options.configId),
      ...(options.testedHistoryId
        ? [ne(backupHistory.id, options.testedHistoryId)]
        : []),
      or(
        eq(backupHistory.status, 'running'),
        gte(backupHistory.startTime, new Date(sinceMs)),
        gte(backupHistory.endTime, new Date(sinceMs))
      )
    ),
    columns: { id: true, status: true, startTime: true, endTime: true },
  });
  return rows.length > 0;
}

async function executeRestoreTestJob(
  entry: VerifyJobEntry,
  config: LoadVerifyConfigRow,
  historyId: string | null,
  runOverride?: typeof runRestoreTest
): Promise<JobOutcome> {
  const append = (line: string) => appendRestoreTestLog(entry, line);
  const started = Date.now();
  append('Starting restore test…');
  const signal = entry.controller.signal;
  let testedHistoryId: string | null = historyId;

  const unavailableOutcome = (options: {
    message: string;
    reason?: string;
    details?: Record<string, unknown>;
    originalError?: string;
  }): JobOutcome => {
    append(`Restore test could not run here: ${options.message}`);
    const payload: RestoreTestResultPayload = {
      kind: 'restore_test',
      ok: false,
      status: 'unavailable',
      checkedAt: new Date().toISOString(),
      historyId: testedHistoryId,
      sourceType: config.sourceType ?? 'unknown',
      summary: options.message,
      durationMs: Date.now() - started,
      unavailableReason: options.message,
      details: {
        ...(options.details ?? {}),
        ...(options.reason ? { reason: options.reason } : {}),
        ...(options.originalError ? { originalError: options.originalError } : {}),
      },
    };
    return {
      status: 'unavailable',
      errorMessage: options.message,
      result: payload,
      mapping: null,
      endTime: new Date(),
    };
  };

  try {
    // Running a restore test while a backup runs is allowed: it tests the
    // previous successful artifact and the backup's retention/GC is skipped
    // while the test reads the destination (neither blocks nor fails the other).
    signal.throwIfAborted();
    const run = runOverride ?? (await import('./restore-test/runner')).runRestoreTest;
    const outcome = await run({
      configId: entry.configId,
      historyId,
      runId: entry.id,
      signal,
      log: (line) => append(line),
      phase: (phase) => {
        entry.phase = phase;
      },
      onHistorySelected: (history) => {
        testedHistoryId = history.id;
      },
    });
    signal.throwIfAborted();
    const durationMs = Date.now() - started;
    const payload: RestoreTestResultPayload = {
      kind: 'restore_test',
      ok: outcome.status === 'ok',
      status: outcome.status,
      checkedAt: new Date().toISOString(),
      historyId: outcome.historyId,
      sourceType: config.sourceType ?? 'unknown',
      summary: outcome.summary,
      durationMs,
      engine: outcome.engine ?? null,
      image: outcome.image ?? null,
      host: outcome.host ?? null,
      ...(outcome.status === 'unavailable'
        ? { unavailableReason: outcome.unavailableReason ?? outcome.summary }
        : {}),
      details: outcome.details,
    };
    append(
      outcome.status === 'ok'
        ? `Restore test passed: ${outcome.summary}`
        : `Restore test could not run here: ${outcome.summary}`
    );
    return {
      status: outcome.status,
      errorMessage:
        outcome.status === 'unavailable'
          ? outcome.unavailableReason ?? outcome.summary
          : null,
      result: payload,
      mapping: null,
      endTime: new Date(),
    };
  } catch (error) {
    const timedOut =
      signal.aborted &&
      !(signal.reason instanceof BackupCancelledError) &&
      signal.reason instanceof Error;
    const cancelledError = cancellationErrorFromSignal(signal);
    if (error instanceof RestoreTestUnavailableError && !signal.aborted) {
      return unavailableOutcome({
        message: error.message,
        reason: error.reason,
        details: error.details,
      });
    }
    if (timedOut) {
      return unavailableOutcome({
        message: (signal.reason as Error).message,
        reason: 'timeout',
      });
    }
    const cancelledUser = Boolean(
      cancelledError && cancelledError.reason === 'user' && !timedOut
    );
    const message = cancelledError
      ? cancelledError.message
      : error instanceof Error
        ? error.message
        : String(error);
    if (cancelledUser) {
      append(`${RUN_CANCELLED_BY_USER_MESSAGE}. Restore test was interrupted.`);
      const payload: RestoreTestResultPayload = {
        kind: 'restore_test',
        ok: false,
        status: 'failed',
        checkedAt: new Date().toISOString(),
        historyId: testedHistoryId,
        sourceType: config.sourceType ?? 'unknown',
        summary: 'Restore test was cancelled',
        durationMs: Date.now() - started,
        cancelled: true,
        details: {},
      };
      return {
        status: 'failed',
        errorMessage: message,
        result: payload,
        mapping: null,
        endTime: new Date(),
      };
    }

    // Environment/resource errors are not a broken backup.
    const infrastructure = classifyRestoreTestInfrastructureError(error);
    if (infrastructure) {
      return unavailableOutcome({
        message: infrastructure.message,
        reason: infrastructure.reason,
        details: infrastructure.details,
      });
    }

    // A backup of this config ran while the test was reading the destination,
    // or retention removed/replaced the tested run: the failure may be a race,
    // not backup damage. Keep the original error in the log.
    const changed = await hasBackupChangedSinceRestoreTestStarted({
      configId: entry.configId,
      testedHistoryId,
      startedAt: entry.startedAt,
    }).catch(() => false);
    if (changed) {
      const changedMessage =
        'The backup changed while it was being tested; it will be tested again';
      append(`Restore test failed: ${message}`);
      append(`Restore test could not run here: ${changedMessage}`);
      const payload: RestoreTestResultPayload = {
        kind: 'restore_test',
        ok: false,
        status: 'unavailable',
        checkedAt: new Date().toISOString(),
        historyId: testedHistoryId,
        sourceType: config.sourceType ?? 'unknown',
        summary: changedMessage,
        durationMs: Date.now() - started,
        unavailableReason: changedMessage,
        details: { reason: 'backup-changed', originalError: message },
      };
      return {
        status: 'unavailable',
        errorMessage: changedMessage,
        result: payload,
        mapping: null,
        endTime: new Date(),
      };
    }

    append(`Restore test failed: ${message}`);
    const payload: RestoreTestResultPayload = {
      kind: 'restore_test',
      ok: false,
      status: 'failed',
      checkedAt: new Date().toISOString(),
      historyId: testedHistoryId,
      sourceType: config.sourceType ?? 'unknown',
      summary: `Restore test failed: ${message}`,
      durationMs: Date.now() - started,
      cancelled: false,
      details: {},
    };
    return {
      status: 'failed',
      errorMessage: message,
      result: payload,
      mapping: null,
      endTime: new Date(),
    };
  }
}

export type StartRestoreTestJobInput = {
  config: LoadVerifyConfigRow;
  historyId?: string | null;
  triggeredBy: string;
  /** Test seams. */
  timeoutMs?: number;
  run?: typeof runRestoreTest;
};

/**
 * Start a restore test as an async verify_runs job (`kind='restore_test'`).
 * Single-flight with verify/repair of the same config, exclusive with repair,
 * and wait-able when a backup is running. Throws `VerifyJobError` for 400/404/409.
 */
export async function startRestoreTestJob(
  input: StartRestoreTestJobInput
): Promise<VerifyJobHandle> {
  if (input.config.sourceType === 'lazybackup_instance') {
    throw new VerifyJobError(
      'Restore tests are not available for LazyBackup instance backups. Restore the archive manually to verify it.',
      400
    );
  }
  const entry = reserveEntry({
    id: crypto.randomUUID(),
    configId: input.config.id,
    kind: 'restore_test',
    readData: false,
    triggeredBy: input.triggeredBy,
  });
  let release: (() => void) | null = null;
  try {
    const waitingId = await findWaitingVerifyRow(input.config.id);
    if (waitingId) throw new VerifyAlreadyRunningError(waitingId);
    try {
      const { findRestoreTestHistory } = await import('./restore-test/runner');
      await findRestoreTestHistory(input.config.id, input.historyId ?? null);
    } catch (error) {
      if (error instanceof RestoreTestRequestError) {
        throw new VerifyJobError(error.message, error.status);
      }
      throw error;
    }
    release = await beginRestoreTest(input.config.id, entry.id);
    entry.releaseRestoreTest = release;
    await recordQuietly(() => createVerifyRunRow(entry), 'start');
  } catch (error) {
    releaseEntry(entry);
    try {
      release?.();
    } catch {
      // ignore
    }
    entry.releaseRestoreTest = undefined;
    throw error;
  }
  const timer = setTimeout(() => {
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error(RESTORE_TEST_TIMEOUT_MESSAGE));
    }
  }, input.timeoutMs ?? RESTORE_TEST_TIMEOUT_MS);
  timer.unref?.();
  const done = runJobAndCleanup(entry, input.config, async () => {
    try {
      return await executeRestoreTestJob(
        entry,
        input.config,
        input.historyId ?? null,
        input.run
      );
    } finally {
      clearTimeout(timer);
    }
  });
  void done.catch(() => {});
  return { id: entry.id, done };
}

/**
 * Evaluate and finish a waiting peer verify once the friend answered every
 * pending check. Safe against concurrent/late callers: only the writer that
 * atomically transitions `waiting` → terminal syncs damage and notifies.
 */
export async function completeWaitingPeerVerify(verifyRunId: string): Promise<boolean> {
  const row = await db.query.verifyRuns.findFirst({
    where: eq(verifyRuns.id, verifyRunId),
  });
  if (!row || row.status !== 'waiting') return false;
  const pending = await countPendingPeerChecks([verifyRunId]);
  if ((pending.get(verifyRunId) ?? 0) > 0) return false;
  const config = await loadVerifyConfig(row.configId);
  if (!config) return false;
  const endTime = new Date();
  const failRow = async (message: string): Promise<boolean> => {
    const updated = await db
      .update(verifyRuns)
      .set({
        status: 'failed',
        endTime,
        errorMessage: message,
        result: null,
        logOutput: capLogOutput(
          `${row.logOutput ?? ''}\nVerification failed: ${message}`
        ) ?? null,
      })
      .where(and(eq(verifyRuns.id, verifyRunId), eq(verifyRuns.status, 'waiting')))
      .returning({ id: verifyRuns.id });
    return updated.length > 0;
  };
  if (!config.destinationPeer) {
    return failRow('The Bro Space friend for this backup is no longer paired.');
  }

  try {
    const support = await prepareDedupVerify(config);
    if (!config.destinationPeer) {
      return failRow('The Bro Space friend for this backup is no longer paired.');
    }
    const snapshot = await buildPeerCatalogSnapshot(config, support.mapping);
    const stored = parseStoredVerifyResult(row.result) as VerifyResultPayload | null;
    if (!stored || !stored.damage) {
      return failRow('The stored verification metadata is missing or invalid.');
    }
    const checks = await loadPeerChecksForRun(verifyRunId);
    const outcomes: PeerCheckOutcome[] = checks
      .filter((check) => check.status === 'done')
      .map((check) => ({
        objectKey: check.objectKey,
        hash: check.hash === true,
        exists: check.exists,
        size: check.size,
        sha256: check.sha256,
        error: check.error,
        expectSize: check.expectSize,
        expectSha256: check.expectSha256,
      }));
    const known = await latestKnownDamage(row.configId);
    const applied = applyPeerCheckOutcomes(stored, snapshot, outcomes, {
      readData: row.readData,
      peerName: config.destinationPeer.name,
      knownDamagedPacks: known?.damage.packs,
    });
    const payload: VerifyResultPayload = {
      destinationKind: 'peer',
      checkedAt: new Date().toISOString(),
      expectedManifests: snapshot.expectedManifests.size,
      ignoredHistoryRuns: support.mapping.ignoredRows,
      ...applied,
      readData: row.readData,
    };
    const status = payload.ok ? 'ok' : 'problems';
    const line = `\nPeer check finished: ${
      payload.ok ? 'OK.' : `${payload.errorCount} problem(s) found.`
    }`;
    const logOutput =
      capLogOutput(`${row.logOutput ?? ''}${line}`) ?? null;
    const updated = await db
      .update(verifyRuns)
      .set({
        status,
        endTime,
        errorMessage: null,
        result: JSON.stringify(payload),
        logOutput,
      })
      .where(and(eq(verifyRuns.id, verifyRunId), eq(verifyRuns.status, 'waiting')))
      .returning({ id: verifyRuns.id });
    if (updated.length === 0) return false;
    await recordQuietly(async () => {
      await deletePeerChecksForRun(verifyRunId);
    }, 'check cleanup');

    try {
      await syncArtifactDamage({
        configId: row.configId,
        verifyRunId,
        payload,
        mapping: support.mapping,
        canClearDamaged:
          row.readData || known?.truncated !== true,
        detectedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.warn('Failed to sync artifact damage flags:', error);
    }
    try {
      await notifyVerifyProblems({
        verifyRunId,
        configId: row.configId,
        configName: config.name ?? null,
        readData: row.readData,
        status,
        result: payload,
        endedAt: endTime,
      });
    } catch (error) {
      console.warn('Failed to notify verification problems:', error);
    }
    return true;
  } catch (error) {
    console.warn('Failed to evaluate peer verification results:', error);
    return false;
  }
}

// --- Public row views ------------------------------------------------------

/**
 * Full row view for GET /api/verifications/:id (and MCP get_verification).
 * While a job is running this includes its live log, phase and progress.
 */
export async function getVerifyRunView(id: string): Promise<VerifyRunView | null> {
  const row = await db.query.verifyRuns.findFirst({
    where: eq(verifyRuns.id, id),
  });
  if (!row) return null;
  const active = row.status === 'running' ? activeEntryById(id) : null;
  const result = parseStoredVerifyResult(row.result);
  const view: VerifyRunView = {
    ...row,
    result,
    progress: active?.progress ?? null,
  };
  if (active) {
    view.logOutput = active.log || row.logOutput;
    view.liveLog = true;
    view.livePhase = active.phase;
  }
  return view;
}

/** Strip the heavy damage lists from a stored result for list responses. */
export function stripVerifyResultForList(result: StoredVerifyResult | null): unknown {
  if (!result) return null;
  if (isRestoreTestResult(result)) return result;
  const stripPayload = (payload: unknown): unknown => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const copy = { ...(payload as Record<string, unknown>) };
    const damage = copy.damage;
    if (damage && typeof damage === 'object' && !Array.isArray(damage)) {
      copy.damage = {
        ...(damage as Record<string, unknown>),
        packs: [],
        indexes: [],
        manifests: [],
      };
    }
    return copy;
  };
  const record = result as unknown as Record<string, unknown>;
  if ('verify' in record && record.verify) {
    return { ...record, verify: stripPayload(record.verify) };
  }
  return stripPayload(record);
}

function serializeVerifyRunForList(row: VerifyRunRow) {
  const { logOutput: _log, ...rest } = row;
  return {
    ...rest,
    result: stripVerifyResultForList(parseStoredVerifyResult(row.result)),
  };
}

export type BackupVerifySummary = {
  runs: Array<Omit<VerifyRunRow, 'result' | 'logOutput'> & { result: unknown }>;
  running: RunningVerifySnapshot | null;
  lastOk: string | null;
  lastDeepOk: string | null;
};

export type BackupRestoreTestSummary = {
  runs: Array<Omit<VerifyRunRow, 'result' | 'logOutput'> & { result: unknown }>;
  running: RunningVerifySnapshot | null;
  lastSuccess: string | null;
  lastFinished: string | null;
};

function snapshotFromEntry(entry: VerifyJobEntry): RunningVerifySnapshot {
  return {
    id: entry.id,
    configId: entry.configId,
    kind: entry.kind,
    readData: entry.readData,
    status: 'running',
    triggeredBy: entry.triggeredBy,
    startTime: entry.startedAt,
    progress: entry.progress,
    phase: entry.phase,
  };
}

function snapshotFromRow(row: VerifyRunRow): RunningVerifySnapshot {
  return {
    id: row.id,
    configId: row.configId,
    kind: row.kind,
    readData: row.readData,
    status: row.status === 'waiting' ? 'waiting' : 'running',
    triggeredBy: row.triggeredBy,
    startTime: row.startTime,
    progress: null,
    phase: null,
  };
}

/** GET /api/backups/:id/verify payload. */
export async function getBackupVerifySummary(configId: string): Promise<BackupVerifySummary> {
  const [rows, latestOk, latestDeepOk, activeRow] = await Promise.all([
    db.query.verifyRuns.findMany({
      where: and(
        eq(verifyRuns.configId, configId),
        ne(verifyRuns.kind, 'restore_test')
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      limit: 20,
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, configId),
        eq(verifyRuns.kind, 'verify'),
        eq(verifyRuns.status, 'ok')
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { startTime: true, endTime: true },
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, configId),
        eq(verifyRuns.kind, 'verify'),
        eq(verifyRuns.status, 'ok'),
        eq(verifyRuns.readData, true)
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { startTime: true, endTime: true },
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, configId),
        ne(verifyRuns.kind, 'restore_test'),
        inArray(verifyRuns.status, ['running', 'waiting'])
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
    }),
  ]);

  const rawActive = activeEntryByConfig(configId);
  const active = rawActive && rawActive.kind !== 'restore_test' ? rawActive : null;
  let running: RunningVerifySnapshot | null = null;
  if (active) {
    running = snapshotFromEntry(active);
  } else if (activeRow && (activeRow.status === 'running' || activeRow.status === 'waiting')) {
    running = snapshotFromRow(activeRow);
  }

  const timeOf = (row: { startTime: Date; endTime: Date | null } | undefined) =>
    row ? new Date(row.endTime ?? row.startTime).toISOString() : null;

  return {
    runs: rows.map(serializeVerifyRunForList),
    running,
    lastOk: timeOf(latestOk),
    lastDeepOk: timeOf(latestDeepOk),
  };
}

/** GET /api/backups/:id/restore-test payload. */
export async function getBackupRestoreTestSummary(
  configId: string
): Promise<BackupRestoreTestSummary> {
  const [rows, latestSuccess, activeRow] = await Promise.all([
    db.query.verifyRuns.findMany({
      where: and(
        eq(verifyRuns.configId, configId),
        eq(verifyRuns.kind, 'restore_test')
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      limit: 20,
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, configId),
        eq(verifyRuns.kind, 'restore_test'),
        eq(verifyRuns.status, 'ok')
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
      columns: { startTime: true, endTime: true },
    }),
    db.query.verifyRuns.findFirst({
      where: and(
        eq(verifyRuns.configId, configId),
        eq(verifyRuns.kind, 'restore_test'),
        inArray(verifyRuns.status, ['running', 'waiting'])
      ),
      orderBy: [desc(verifyRuns.startTime), desc(sql`rowid`)],
    }),
  ]);
  const activeEntry = activeEntryByConfig(configId);
  const active = activeEntry && activeEntry.kind === 'restore_test' ? activeEntry : null;
  let running: RunningVerifySnapshot | null = null;
  if (active) {
    running = snapshotFromEntry(active);
  } else if (activeRow && (activeRow.status === 'running' || activeRow.status === 'waiting')) {
    running = snapshotFromRow(activeRow);
  }
  const timeOf = (row: { startTime: Date; endTime: Date | null } | undefined) =>
    row ? new Date(row.endTime ?? row.startTime).toISOString() : null;
  const serialized = rows.map(serializeVerifyRunForList);
  return {
    runs: serialized,
    running,
    lastSuccess: timeOf(latestSuccess),
    lastFinished: serialized.length > 0 ? timeOf(rows[0]) : null,
  };
}

// --- Startup reconciliation + after-run trigger ---------------------------

/**
 * No verify/repair job survives a restart: mark leftover `running` rows failed.
 * `waiting` rows (Bro Space object checks) survive restarts and are untouched.
 */
export async function markInterruptedVerifyRuns(options?: {
  database?: Pick<typeof db, 'update'>;
  now?: Date;
}): Promise<number> {
  const database = options?.database ?? db;
  const now = options?.now ?? new Date();
  const updated = await database
    .update(verifyRuns)
    .set({
      status: 'failed',
      endTime: now,
      errorMessage: INTERRUPTED_VERIFY_MESSAGE,
    })
    .where(eq(verifyRuns.status, 'running'))
    .returning({ id: verifyRuns.id });
  return updated.length;
}

/**
 * After a successful backup run: if the config has history rows marked with
 * `artifact_damage`, start a quick verification so healed runs get cleared.
 * Fire-and-forget safe: never throws and ignores an already-running check.
 */
export async function triggerAfterRunVerify(configId: string): Promise<string | null> {
  try {
    const damaged = await db.query.backupHistory.findFirst({
      where: and(
        eq(backupHistory.configId, configId),
        isNotNull(backupHistory.artifactDamage),
        eq(backupHistory.status, 'success'),
        eq(backupHistory.artifactRemoved, false)
      ),
      columns: { id: true },
    });
    if (!damaged) return null;
    if (activeEntryByConfig(configId)) return null;
    const config = await loadVerifyConfig(configId);
    if (!config) return null;
    const job = await startVerifyJob({
      config,
      readData: false,
      triggeredBy: VERIFY_TRIGGER_AFTER_RUN,
      manual: false,
    });
    void job.done.catch(() => {});
    return job.id;
  } catch (error) {
    if (
      !(error instanceof VerifyAlreadyRunningError) &&
      !(error instanceof DedupVerifyUnsupportedError)
    ) {
      console.warn('After-run verification could not start:', error);
    }
    return null;
  }
}
