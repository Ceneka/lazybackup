import {
  applyPendingInstanceRestore,
  RECOVERED_SUFFIX,
  UnfinishedRestoreSwapError,
} from './lib/recovery/apply-pending';
import { resolveSqliteFilePath } from './lib/db/sqlite-path';
import { clearRecoveryWorkDir } from './lib/recovery/paths';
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
  await clearRecoveryWorkDir(resolveSqliteFilePath()).catch((error) => {
    console.error('Could not clean recovery scratch files:', error);
  });
  const { runMigration } = await import('./lib/db/migrate');
  const { markInterruptedRunningBackups } = await import(
    './lib/backup/interrupted-runs'
  );
  const { startPeerSyncWorker } = await import('./lib/peer/sync-worker');
  const { watchBackupStorageStats } = await import('./lib/backup/storage-stats');

  console.log('🚀 Server starting - running database migrations...');
  await runMigration();
  console.log('✅ Database migrations completed');

  // Before anything can be scheduled, also from an API route.
  const { loadRecoveryPause, startAutomationUnlessPaused } = await import(
    './lib/recovery/pause'
  );
  await loadRecoveryPause(`${resolveSqliteFilePath()}${RECOVERED_SUFFIX}`);

  const interruptedCount = await markInterruptedRunningBackups();
  if (interruptedCount > 0) {
    console.log(
      `⚠️ Marked ${interruptedCount} interrupted backup run(s) as failed`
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

  // SSH keys generated in server/Git forms but never used are swept hourly.
  const { startProvisionalKeySweeper } = await import('./lib/ssh/provisional-keys');
  startProvisionalKeySweeper();

  console.log('🚀 Initializing server components...');
  const { sweepOrphanPeerUploadTemps } = await import('./lib/peer/capped-body');
  const { getPeerIncomingDir } = await import('./lib/peer/storage');
  const swept = await sweepOrphanPeerUploadTemps(undefined, undefined, [
    getPeerIncomingDir(),
  ]).catch(() => 0);
  if (swept > 0) {
    console.log(`🧹 Removed ${swept} stale peer upload temp dir(s)`);
  }
  const { startAutomation } = await import('./lib/startup/automation');
  if (!(await startAutomationUnlessPaused(startAutomation))) {
    console.warn(
      '⏸️ This instance was recovered from a backup: schedules, retries, verification and retention stay paused. Make sure the original instance is off, then press "Resume schedules" in the web UI.'
    );
  }
  // Silent missed schedules never produce a failed run: the overdue checker
  // sends backup.overdue through the failure webhook once per overdue stretch. It also
  // runs while a recovered instance is paused: a forgotten pause must be noticed.
  // First pass ~5 min after boot so startup catch-up can run, then every 10 min.
  const { startOverdueAlertChecker } = await import('./lib/notify/overdue-alert');
  startOverdueAlertChecker();
  startPeerSyncWorker();
  // Warm the dashboard storage totals so the first visit does not walk the tree.
  watchBackupStorageStats();
  // Warm the release/security check (skipped when DISABLE_UPDATE_CHECK is on).
  const { getAppUpdateInfo } = await import('./lib/version/check-update');
  void getAppUpdateInfo().catch(() => {});
  console.log('✅ Server components initialized successfully');
}

export async function onStartupReady(): Promise<void> {
  const { clearStartupFailureAlert } = await import('./lib/startup/failure-alert');
  await clearStartupFailureAlert();
}

export async function onStartupFailed(error: unknown): Promise<void> {
  const { alertStartupFailure } = await import('./lib/startup/failure-alert');
  await alertStartupFailure(error);
}
