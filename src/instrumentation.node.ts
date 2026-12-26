import { applyPendingInstanceRestore, UnfinishedRestoreSwapError } from './lib/recovery/apply-pending';
import { resolveSqliteFilePath } from './lib/db/sqlite-path';
import { blockDatabase } from './lib/startup/state';

/**
 * Swap in a staged instance restore before anything opens the database
 * (the db client is created when '@/lib/db' loads, so this must run first).
 */
async function applyStagedInstanceRestore(): Promise<void> {
  try {
    const result = await applyPendingInstanceRestore(resolveSqliteFilePath());
    if (result.applied) {
      console.log(
        `♻️ Restored instance database staged from peer ${result.marker.fromPeerId}; previous files kept as ${result.preRestoreBase}*`
      );
    }
  } catch (error) {
    if (error instanceof UnfinishedRestoreSwapError) {
      // The files are half-way moved: opening the path would create an empty
      // database. Fail startup; the next start finishes the swap.
      blockDatabase();
      throw error;
    }
    console.error('❌ Staged instance restore could not be applied; starting with the current database:', error);
  }
}

/**
 * Node-only startup (migrations + cron). Loaded from instrumentation.ts with
 * webpackIgnore so Next does not bundle child_process/fs/ssh into the
 * instrumentation graph.
 */
export async function registerNode(): Promise<void> {
  await applyStagedInstanceRestore();
  const { runMigration } = await import('./lib/db/migrate');
  const { markInterruptedRunningBackups } = await import(
    './lib/backup/interrupted-runs'
  );
  const { initializeScheduler } = await import('./lib/scheduler');
  const { startPeerSyncWorker } = await import('./lib/peer/sync-worker');
  const { watchBackupStorageStats } = await import('./lib/backup/storage-stats');

  console.log('🚀 Server starting - running database migrations...');
  await runMigration();
  console.log('✅ Database migrations completed');

  const interruptedCount = await markInterruptedRunningBackups();
  if (interruptedCount > 0) {
    console.log(
      `⚠️ Marked ${interruptedCount} interrupted backup run(s) as failed`
    );
  }

  // Deduplicated Bro Space runs: clean objects of failed/interrupted runs and
  // housekeep tracking rows of fully delivered successful runs.
  const { reconcilePeerRunObjectsAtStartup } = await import(
    './lib/backup/dedup-peer-cleanup'
  );
  const peerRunCleanup = await reconcilePeerRunObjectsAtStartup().catch(
    (error) => {
      console.error('❌ Failed to reconcile peer dedup run objects:', error);
      return { failedRunsCleaned: 0, deliveredRuns: 0 };
    }
  );
  if (
    peerRunCleanup.failedRunsCleaned > 0 ||
    peerRunCleanup.deliveredRuns > 0
  ) {
    console.log(
      `🧹 Peer dedup cleanup: ${peerRunCleanup.failedRunsCleaned} failed run(s), ${peerRunCleanup.deliveredRuns} delivered run(s)`
    );
  }

  // Restores run in this process too: a restart leaves `running` rows behind.
  const { markInterruptedRestoreRuns } = await import(
    './lib/backup/restore-runs'
  );
  const interruptedRestores = await markInterruptedRestoreRuns();
  if (interruptedRestores > 0) {
    console.log(
      `⚠️ Marked ${interruptedRestores} interrupted restore run(s) as failed`
    );
  }

  // Verifications/repairs also run in this process: fail leftover `running`
  // rows (Bro `waiting` rows survive restarts and are not touched).
  const { markInterruptedVerifyRuns } = await import('./lib/backup/verify-runs');
  const interruptedVerifies = await markInterruptedVerifyRuns();
  if (interruptedVerifies > 0) {
    console.log(
      `⚠️ Marked ${interruptedVerifies} interrupted verification run(s) as failed`
    );
  }

  // Restore tests also run in this process: fail leftover `running` rows.
  // Containers/temp dirs from a crash are cleaned right after the temp sweep
  // below (labeled for this instance only).
  // (markInterruptedVerifyRuns already covered all verify_runs kinds.)

  // Crash-clean stale restore-test containers (label = this instance only).
  // Fire-and-forget: a hung Docker daemon must not delay startup. The cleanup
  // skips containers owned by a restore test that started in the meantime.
  const { startRestoreTestContainerCleanup } = await import(
    './lib/backup/restore-test/command'
  );
  startRestoreTestContainerCleanup();

  // SSH keys generated in server/Git forms but never used are swept hourly.
  const { startProvisionalKeySweeper } = await import('./lib/ssh/provisional-keys');
  startProvisionalKeySweeper();

  console.log('🚀 Initializing server components...');
  // A crash can leave plaintext archives in os.tmpdir() and aborted local
  // landings as `.partial` files. Sweep them before any run starts.
  const { processStartMs, sweepStaleAppTemps } = await import('./lib/maintenance/temp-sweep');
  const sweptTemps = await sweepStaleAppTemps({ liveSinceMs: processStartMs() }).catch(() => null);
  if (
    sweptTemps &&
    (sweptTemps.tempDirsRemoved > 0 || sweptTemps.partialFilesRemoved > 0)
  ) {
    console.log(
      `🧹 Removed ${sweptTemps.tempDirsRemoved} stale temp dir(s) and ${sweptTemps.partialFilesRemoved} partial archive(s)`
    );
  }
  const { sweepOrphanPeerUploadTemps } = await import('./lib/peer/capped-body');
  const { getPeerIncomingDir } = await import('./lib/peer/storage');
  const swept = await sweepOrphanPeerUploadTemps(undefined, undefined, [
    getPeerIncomingDir(),
  ]).catch(() => 0);
  if (swept > 0) {
    console.log(`🧹 Removed ${swept} stale peer upload temp dir(s)`);
  }
  await initializeScheduler();
  // Retry timers live in process memory: resume pending/scheduled chains
  // persisted in backup_history before catch-up starts. Future retries re-arm;
  // overdue/pending ones retry soon through the same run queue.
  const { resumeScheduledRetriesAtStartup } = await import(
    './lib/scheduler/run-queue-service'
  );
  const resumedRetries = await resumeScheduledRetriesAtStartup().catch(
    (error) => {
      console.error('❌ Failed to resume persisted retries:', error);
      return { resumed: 0, finalized: 0, exhaustedOlder: 0 };
    }
  );
  if (
    resumedRetries.resumed > 0 ||
    resumedRetries.finalized > 0 ||
    resumedRetries.exhaustedOlder > 0
  ) {
    console.log(
      `🔁 Retry resume: ${resumedRetries.resumed} resumed, ${resumedRetries.finalized} resolved${resumedRetries.exhaustedOlder > 0 ? `, ${resumedRetries.exhaustedOlder} older row(s) exhausted` : ''}`
    );
  }
  // Daily history janitor: retention for old finished runs, log trimming,
  // WAL checkpoint and an occasional VACUUM. First pass ~5 min after boot.
  const { startMaintenanceJanitor } = await import('./lib/maintenance/janitor');
  startMaintenanceJanitor();
  // Silent missed schedules never produce a failed run: the overdue checker
  // sends backup.overdue through the failure webhook once per overdue stretch.
  // First pass ~5 min after boot so startup catch-up can run, then every 10 min.
  const { startOverdueAlertChecker } = await import('./lib/notify/overdue-alert');
  startOverdueAlertChecker();
  // Scheduled deduplicated-store verification: first tick ~15 min after boot,
  // then hourly. Due configs run one at a time up to the global job cap.
  const { startVerifyScheduler } = await import('./lib/maintenance/verify-scheduler');
  startVerifyScheduler();
  // Opt-in: replay runs missed while the app was down, strictly one at a time.
  // Fire-and-forget so a long catch-up does not block startup.
  const { runMissedBackups } = await import('./lib/scheduler/catch-up');
  void runMissedBackups().catch((error) => {
    console.error('❌ Catch-up of missed backups failed:', error);
  });
  // A restart between a parent success and its linked copies would otherwise
  // drop the 3-2-1 copy forever; replay those after a short settle delay.
  const { startLinkedCopyReconciliation } = await import(
    './lib/backup/linked-copy-reconcile'
  );
  void startLinkedCopyReconciliation().catch((error) => {
    console.error('❌ Linked copy reconciliation failed:', error);
  });
  startPeerSyncWorker();
  // Warm the dashboard storage totals so the first visit does not walk the tree.
  watchBackupStorageStats();
  // Warm the release/security check (skipped when DISABLE_UPDATE_CHECK is on).
  const { getAppUpdateInfo } = await import('./lib/version/check-update');
  void getAppUpdateInfo().catch(() => {});
  console.log('✅ Server components initialized successfully');
}
