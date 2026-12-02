/** Gives the POST /api/quit response time to reach the browser before the server stops. */
export const QUIT_DELAY_MS = 200;

export type QuitActions = {
  stop: () => void;
  exit: (code: number) => void;
};

/** Stops the server and exits shortly after; the caller has already answered the request. */
export function scheduleQuit(actions: QuitActions, delayMs: number = QUIT_DELAY_MS): void {
  setTimeout(() => {
    try {
      actions.stop();
    } catch {
      /* exiting anyway */
    }
    actions.exit(0);
  }, delayMs);
}
