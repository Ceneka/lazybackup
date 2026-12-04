import { Alert, Button, Card, CardTitle, Hint } from '../primitives';
import { timeAgo } from '../../lib/format';
import { useLive } from '../../lib/live';
import { folderTitle, isActiveJob, jobPercent, type OwnFolder } from '../../lib/own';
import { useOwnState } from '../../lib/own-state';
import { displayName } from '../../lib/status';

/**
 * Overview's summary of "My backups". Hidden when the agent has no such
 * feature (older agents omit `status.own`).
 */
export function OwnSummaryCard({ onOpen }: { onOpen: () => void }) {
  const { status } = useLive();
  const own = useOwnState({ live: true });
  if (!status?.own) return null;

  const { keyConfirmed, runningJob } = status.own;
  // Until a key exists at all, the card asks to set one up; a key that exists but was never saved asks to save it.
  const keyExists = own.state?.key.exists ?? false;
  const folders = own.state?.folders ?? [];
  const host = displayName(status.config);
  const latest = newestRun(folders);
  const running = runningJob && isActiveJob(runningJob) ? runningJob : null;
  const runningFolder = running ? folders.find((folder) => folder.id === running.folderId) : undefined;
  const percent = running ? jobPercent(running) : null;

  return (
    <Card labelledBy="own-summary-title" className="grid gap-3">
      <CardTitle id="own-summary-title">My backups</CardTitle>

      {status.own.folders === 0 ? (
        <Hint>Back up your own folders to {host}, encrypted so only you can open them.</Hint>
      ) : (
        <p className="text-[0.95rem]">
          {status.own.folders} {status.own.folders === 1 ? 'folder' : 'folders'} · Last backup{' '}
          {latest ? timeAgo(latest) : 'not yet'}
        </p>
      )}

      {running && (
        <p role="status" aria-live="polite" className="text-sm font-semibold">
          Backing up {runningFolder ? folderTitle(runningFolder) : 'a folder'}
          {percent !== null ? ` · ${percent}%` : '…'}
        </p>
      )}

      {!keyConfirmed && (
        <Alert tone="warn">
          {keyExists
            ? 'Your backup key isn’t saved yet. Without it nobody can open your backups, so save it before the first backup.'
            : 'Set up your backup key before the first backup. Without it nobody can open your backups.'}
        </Alert>
      )}

      <div className="flex flex-wrap gap-2">
        {!keyConfirmed ? (
          <Button onClick={onOpen}>{keyExists ? 'Save my backup key' : 'Set up my backup key'}</Button>
        ) : (
          <Button variant="secondary" onClick={onOpen}>
            Open My backups
          </Button>
        )}
      </div>
    </Card>
  );
}

/** The most recent finished backup across folders, as an ISO time, or null. */
export function newestRun(folders: Pick<OwnFolder, 'lastRunAt'>[]): string | null {
  let best: string | null = null;
  for (const folder of folders) {
    if (!folder.lastRunAt) continue;
    if (!best || Date.parse(folder.lastRunAt) > Date.parse(best)) best = folder.lastRunAt;
  }
  return best;
}
