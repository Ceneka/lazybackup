/**
 * In-memory registry of history rows whose failure webhook is deferred to the
 * scheduled-retry controller.
 *
 * A queued run registers its history id before `executeBackup`; if the run
 * fails, `updateBackupHistoryFailure` writes `retry_state='pending'` instead of
 * firing the webhook. The controller then either schedules a retry (alert stays
 * deferred) or resolves the row as exhausted and fires the webhook.
 *
 * Instrumentation and route handlers can load separate copies of a module, so
 * the set lives on globalThis (same pattern as run-queue-service/run-control).
 */

type GlobalWithDeferredFailures = typeof globalThis & {
  __lazybackupDeferredFailureNotifications?: Set<string>;
};

const globalState = globalThis as GlobalWithDeferredFailures;
const deferred: Set<string> =
  globalState.__lazybackupDeferredFailureNotifications ??
  (globalState.__lazybackupDeferredFailureNotifications = new Set<string>());

export function deferFailureNotification(historyId: string): void {
  deferred.add(historyId);
}

export function isFailureNotificationDeferred(historyId: string): boolean {
  return deferred.has(historyId);
}

/** Remove the registration (call in a `finally` after the run finishes). */
export function clearFailureNotificationDeferral(historyId: string): void {
  deferred.delete(historyId);
}

/** Test helper: drop every pending deferral registration. */
export function resetFailureNotificationDeferralsForTests(): void {
  deferred.clear();
}
