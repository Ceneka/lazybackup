/**
 * Everything that runs by itself and can write to or delete from a destination
 * or another host. A recovered instance starts it only once someone confirms
 * that the original is gone (`lib/recovery/pause.ts`), possibly hours after
 * boot, so nothing here may assume it runs during startup.
 */
export async function startAutomation(): Promise<void> {
  // Deduplicated Bro Space runs: clean objects of failed/interrupted runs and
  // housekeep tracking rows of fully delivered successful runs.
  const { reconcilePeerRunObjectsAtStartup } = await import(
    '@/lib/backup/dedup-peer-cleanup'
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

  // Crash-clean stale restore-test containers (label = this instance only).
  // Fire-and-forget: a hung Docker daemon must not delay startup. The cleanup
  // skips containers owned by a restore test that started in the meantime.
  const { startRestoreTestContainerCleanup } = await import(
    '@/lib/backup/restore-test/command'
  );
  startRestoreTestContainerCleanup();

  // Crash safety: a killed run may leave containers stopped. Start them again
  // in the background (retries unreachable hosts). Not under recovery pause:
  // this runs from startAutomation, which is skipped while paused.
  const { resumeStoppedContainersAtStartup } = await import(
    '@/lib/backup/stopped-containers-startup'
  );
  void resumeStoppedContainersAtStartup().catch((error) => {
    console.error('❌ Failed to restart stopped containers:', error);
  });

  // A crash can leave plaintext archives in os.tmpdir() and aborted local
  // landings as `.partial` files. Sweep them before any run starts.
  const { processStartMs, sweepStaleAppTemps } = await import('@/lib/maintenance/temp-sweep');
  const sweptTemps = await sweepStaleAppTemps({ liveSinceMs: processStartMs() }).catch(() => null);
  if (
    sweptTemps &&
    (sweptTemps.tempDirsRemoved > 0 || sweptTemps.partialFilesRemoved > 0)
  ) {
    console.log(
      `🧹 Removed ${sweptTemps.tempDirsRemoved} stale temp dir(s) and ${sweptTemps.partialFilesRemoved} partial archive(s)`
    );
  }
  const { initializeScheduler } = await import('@/lib/scheduler');
  await initializeScheduler();
  // Retry timers live in process memory: resume pending/scheduled chains
  // persisted in backup_history before catch-up starts. Future retries re-arm;
  // overdue/pending ones retry soon through the same run queue.
  const { resumeScheduledRetriesAtStartup } = await import(
    '@/lib/scheduler/run-queue-service'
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
  const { startMaintenanceJanitor } = await import('@/lib/maintenance/janitor');
  startMaintenanceJanitor();
  // Scheduled deduplicated-store verification: first tick ~15 min after boot,
  // then hourly. Due configs run one at a time up to the global job cap.
  const { startVerifyScheduler } = await import('@/lib/maintenance/verify-scheduler');
  startVerifyScheduler();
  // Opt-in: replay runs missed while the app was down, strictly one at a time.
  // Fire-and-forget so a long catch-up does not block startup.
  const { runMissedBackups } = await import('@/lib/scheduler/catch-up');
  void runMissedBackups().catch((error) => {
    console.error('❌ Catch-up of missed backups failed:', error);
  });
  // A restart between a parent success and its linked copies would otherwise
  // drop the 3-2-1 copy forever; replay those after a short settle delay.
  const { startLinkedCopyReconciliation } = await import(
    '@/lib/backup/linked-copy-reconcile'
  );
  void startLinkedCopyReconciliation().catch((error) => {
    console.error('❌ Linked copy reconciliation failed:', error);
  });
}
