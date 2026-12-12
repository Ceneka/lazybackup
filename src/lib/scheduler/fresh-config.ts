/**
 * A cron tick is scheduled with the config row as it looked at scheduling
 * time. Server credentials and S3 secrets live on related rows, so edits do
 * not reschedule the job. The tick reloads the row (and its endpoints) by id
 * and only runs when it is still enabled and is not a linked copy.
 */
export type RunnableBackupConfig = {
  id: string;
  name: string;
  enabled: boolean;
  copyOfConfigId?: string | null;
};

export function isRunnableBackupConfig<T extends RunnableBackupConfig>(
  config: T | null | undefined
): config is T {
  return Boolean(config && config.enabled && !config.copyOfConfigId);
}

/**
 * Reload the config right before firing and hand the fresh row to `startRun`.
 * Returns true when a run was started; false when it was skipped.
 */
export async function runBackupWithFreshConfig<T extends RunnableBackupConfig>(
  config: Pick<T, 'id' | 'name'>,
  deps: {
    loadConfig: (id: string) => Promise<T | null | undefined>;
    startRun: (config: T) => Promise<void>;
    log?: (line: string) => void;
  }
): Promise<boolean> {
  const log = deps.log ?? console.log;
  const fresh = await deps.loadConfig(config.id);

  if (!isRunnableBackupConfig(fresh)) {
    log(
      `Skipping scheduled run for ${config.name}: configuration was deleted, disabled, or became a linked copy`
    );
    return false;
  }

  log(`Running backup for ${fresh.name}...`);
  await deps.startRun(fresh);
  return true;
}
