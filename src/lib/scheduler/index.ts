import { CronJob } from 'cron';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { backupConfigs } from '../db/schema';
import { automationHold } from '../recovery/pause';
import { getAppTimezone, loadAppTimezone } from '../settings/timezone';
import { enqueueScheduledRun } from './run-queue-service';

// Active cron jobs by config id. Jobs are created at startup (instrumentation)
// and edited from API routes, which load separate copies of this module: with a
// per-module map an edit could not stop the job it replaces. Same pattern as
// run-control.ts / run-queue-service.ts.
type GlobalWithCronJobs = typeof globalThis & {
  __lazybackupCronJobs?: Map<string, CronJob>;
};
const activeJobs = ((globalThis as GlobalWithCronJobs).__lazybackupCronJobs ??=
  new Map<string, CronJob>());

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
  const hold = automationHold();
  if (hold) {
    console.log(`No backup was scheduled: ${hold}`);
    return;
  }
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

  // Resuming schedules every enabled backup from the database.
  const hold = automationHold();
  if (hold) {
    console.log(`Did not schedule ${config.name} (${config.id}): ${hold}`);
    return;
  }

  const tz = timeZone ?? (await getAppTimezone());
  // Another call may have scheduled this config while the timezone was read.
  if (activeJobs.has(config.id)) stopBackup(config.id);
  
  // Create a new cron job in the configured app timezone. Ticks do not run the
  // backup directly: they wait for a deterministic per-config jitter and then
  // enqueue it in the global run queue (bounded concurrency, retries).
  try {
    const job: CronJob = CronJob.from({
      cronTime: config.schedule,
      onTick: () => {
        void onScheduledTick(config, tz, job).catch((error) => {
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

/**
 * Run a tick only if its job still represents the stored schedule. A job that
 * was replaced, or whose schedule or timezone changed without a reschedule,
 * stops itself; in the second case the stored schedule takes its place, so the
 * backup never ends up without a job.
 */
async function onScheduledTick(
  config: { id: string; name: string; schedule: string },
  timeZone: string,
  job: CronJob
): Promise<void> {
  if (activeJobs.get(config.id) !== job) {
    job.stop();
    console.log(`Dropped a tick of a replaced schedule for ${config.name} (${config.id})`);
    return;
  }

  let stored;
  let currentTimeZone = timeZone;
  try {
    [stored, currentTimeZone] = await Promise.all([
      db.query.backupConfigs.findFirst({
        where: eq(backupConfigs.id, config.id),
        with: backupWithEndpoints,
      }),
      loadAppTimezone(),
    ]);
  } catch (error) {
    // Not being able to check is no reason to skip a backup.
    console.error(`Could not check the stored schedule of ${config.name} (${config.id}):`, error);
  }
  // Deleted and disabled backups are dropped by the queue, which reloads them.
  if (
    stored &&
    stored.enabled &&
    (stored.schedule !== config.schedule || currentTimeZone !== timeZone)
  ) {
    console.log(
      `Dropped a tick of an outdated schedule for ${config.name} (${config.id}): ${config.schedule} (${timeZone}) is now ${stored.schedule} (${currentTimeZone})`
    );
    if (activeJobs.get(config.id) === job) {
      await scheduleBackup(stored, currentTimeZone);
    }
    job.stop();
    return;
  }

  await enqueueScheduledRun(config, 'schedule');
}
