import { markStartupFailed, markStartupReady, markStartupStarting } from './state';

/** What `instrumentation.node.ts` exports. */
export type NodeStartup = {
  registerNode: () => Promise<void>;
  onStartupReady: () => Promise<unknown>;
  onStartupFailed: (error: unknown) => Promise<unknown>;
};

/**
 * Run the server startup and record how it ended. A failure keeps the process
 * up on purpose: exiting would only make the container restart in a loop, while
 * `/api/health` answering 503 marks it unhealthy with the reason still in the
 * log. Never throws.
 *
 * This file is also compiled for the Edge bundle: everything that needs Node
 * comes from `load`, which next.config.ts stubs there.
 */
export async function runStartup(load: () => Promise<NodeStartup>): Promise<void> {
  markStartupStarting();
  let node: NodeStartup | undefined;
  try {
    node = await load();
    await node.registerNode();
    markStartupReady();
    void node.onStartupReady().catch(() => {});
  } catch (error) {
    console.error('❌ Error during server initialization:', error);
    console.error(
      '❌ LazyBackup did not finish starting: scheduled backups may not run. /api/health answers 503 until a restart succeeds.'
    );
    markStartupFailed(error);
    void node?.onStartupFailed(error).catch((alertError) => {
      console.error('Could not send the startup failure alert:', alertError);
    });
  }
}
