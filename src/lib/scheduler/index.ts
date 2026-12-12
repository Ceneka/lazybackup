import { CronJob } from 'cron';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { backupConfigs } from '../db/schema';
import { getAppTimezone } from '../settings/timezone';
import { runBackupWithFreshConfig } from './fresh-config';

// Map to store active cron jobs
const activeJobs = new Map<string, CronJob>();

/** Relations a backup run needs from its config (see executeBackup). */
const backupWithEndpoints = {
  server: true,
  destinationServer: true,
  sourceS3Profile: true,
  destinationS3Profile: true,
  destinationPeer: true,
  sourceGitRepo: true,
} as const;

/**
 * Reload one runnable config with all endpoint relations. Used by the cron
 * tick so a run sees server/S3/Git edits made after it was scheduled.
 */
export async function loadRunnableBackupConfig(id: string) {
  return db.query.backupConfigs.findFirst({
    where: and(
      eq(backupConfigs.id, id),
      eq(backupConfigs.enabled, true),
      isNull(backupConfigs.copyOfConfigId)
    ),
    with: backupWithEndpoints,
  });
}

// Initialize the scheduler
export async function initializeScheduler() {
  console.log('Initializing backup scheduler...');
  
  // Get all enabled backup configurations (linked copies run from their parent,
  // never on their own cron).
  const configs = await db.query.backupConfigs.findMany({
    where: and(
      eq(backupConfigs.enabled, true),
      isNull(backupConfigs.copyOfConfigId)
    ),
    with: backupWithEndpoints,
  });

  const timeZone = await getAppTimezone();
  console.log(`Scheduler timezone: ${timeZone}`);
  
  // Schedule each backup
  for (const config of configs) {
    await scheduleBackup(config, timeZone);
  }
  
  console.log(`Scheduled ${configs.length} backup jobs`);
}

// Function to restart the scheduler
export async function restartScheduler() {
  console.log('Restarting backup scheduler...');
  
  // Stop all active jobs
  activeJobs.forEach((job, id) => {
    try {
      job.stop();
      console.log(`Stopped job ${id}`);
    } catch (error) {
      console.error(`Error stopping job ${id}:`, error);
    }
  });
  
  // Clear the jobs map
  activeJobs.clear();
  
  // Re-initialize the scheduler
  await initializeScheduler();
  
  console.log('Scheduler restarted successfully');
  return true;
}

// Stop a scheduled backup
export function stopBackup(backupId: string): boolean {
  if (activeJobs.has(backupId)) {
    try {
      const job = activeJobs.get(backupId);
      job?.stop();
      activeJobs.delete(backupId);
      console.log(`Stopped and removed backup job for ID ${backupId}`);
      return true;
    } catch (error) {
      console.error(`Error stopping backup job for ID ${backupId}:`, error);
      return false;
    }
  }
  console.log(`No active job found for backup ID ${backupId}`);
  return false;
}

// Schedule a single backup
export async function scheduleBackup(config: any, timeZone?: string) {
  // Cancel existing job if it exists
  stopBackup(config.id);

  // Linked copies are triggered by their parent run; never register a cron job
  // (even a valid placeholder schedule would otherwise fire once a year).
  if (config.copyOfConfigId) {
    return;
  }

  const tz = timeZone ?? (await getAppTimezone());
  
  // Create a new cron job in the configured app timezone
  try {
    const job = CronJob.from({
      cronTime: config.schedule,
      onTick: () => runBackup(config),
      start: true,
      timeZone: tz,
    });
    
    // Store the job
    activeJobs.set(config.id, job);
    
    console.log(
      `Scheduled backup job for ${config.name} (${config.id}) with schedule ${config.schedule} (${tz})`
    );
  } catch (error) {
    console.error(`Failed to schedule backup job for ${config.name} (${config.id}):`, error);
  }
}

// Run a backup: reload the config (endpoints included) then execute it.
export async function runBackup(config: any) {
  await runBackupWithFreshConfig(config, {
    loadConfig: loadRunnableBackupConfig,
    startRun: startScheduledBackupRun,
  });
}

async function startScheduledBackupRun(config: any) {
  const { assertCanStartBackup, isBackupStartConflictError, withBackupStartLock } =
    await import('../backup/concurrent-run');

  let historyEntry;
  try {
    // Create a backup history record under the same lock as manual runs so two
    // starts cannot both pass the running check. A parent also waits while a
    // linked copy is still reading its output.
    const { createBackupHistoryEntry } = await import('../backup/history');
    const { assertLinkedCopiesIdle } = await import('../backup/linked-copy-runner');
    historyEntry = await withBackupStartLock(config.id, async () => {
      await assertCanStartBackup(config.id);
      await assertLinkedCopiesIdle(config.id);
      return createBackupHistoryEntry(config.id, { backupName: config.name });
    });
  } catch (error) {
    if (isBackupStartConflictError(error)) {
      console.log(
        `Skipping scheduled run for ${config.name}: already running (${error.historyId})`
      );
      return;
    }
    throw error;
  }

  const historyId = historyEntry.id;
  
  try {
    // Import the executeBackup function from the backup module
    const { executeBackup } = await import('../backup');
    
    // Execute the backup using the unified implementation
    await executeBackup(config, historyId);
    
    console.log(`Backup completed successfully for ${config.name}`);
  } catch (error) {
    // executeBackup records failure in DB and rethrows; log here for scheduler context
    console.error(`Backup failed for ${config.name}:`, error);
  }
}
