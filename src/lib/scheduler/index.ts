import { CronJob } from 'cron';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { backupConfigs } from '../db/schema';
import { getAppTimezone } from '../settings/timezone';
import { enqueueScheduledRun } from './run-queue-service';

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
  
  // Create a new cron job in the configured app timezone. Ticks do not run the
  // backup directly: they wait for a deterministic per-config jitter and then
  // enqueue it in the global run queue (bounded concurrency, retries).
  try {
    const job = CronJob.from({
      cronTime: config.schedule,
      onTick: () => {
        void enqueueScheduledRun(config, 'schedule').catch((error) => {
          console.error(
            `Failed to enqueue scheduled backup for ${config.name} (${config.id}):`,
            error
          );
        });
      },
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
