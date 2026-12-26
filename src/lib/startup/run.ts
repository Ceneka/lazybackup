import { markStartupFailed, markStartupReady, markStartupStarting } from './state';

type StartupHooks = {
  onReady: () => Promise<void>;
  onFailed: (error: unknown) => Promise<unknown>;
};

const defaultHooks: StartupHooks = {
  onReady: async () => (await import('./failure-alert')).clearStartupFailureAlert(),
  onFailed: async (error) => (await import('./failure-alert')).alertStartupFailure(error),
};

/**
 * Run the server startup and record how it ended. A failure keeps the process
 * up on purpose: exiting would only make the container restart in a loop, while
 * `/api/health` answering 503 marks it unhealthy with the reason still in the
 * log. Never throws.
 */
export async function runStartup(
  start: () => Promise<void>,
  hooks: StartupHooks = defaultHooks
): Promise<void> {
  markStartupStarting();
  try {
    await start();
    markStartupReady();
    void hooks.onReady().catch(() => {});
  } catch (error) {
    console.error('❌ Error during server initialization:', error);
    console.error(
      '❌ LazyBackup did not finish starting: scheduled backups may not run. /api/health answers 503 until a restart succeeds.'
    );
    markStartupFailed(error);
    void hooks.onFailed(error).catch((alertError) => {
      console.error('Could not send the startup failure alert:', alertError);
    });
  }
}
