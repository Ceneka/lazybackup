import { useEffect, useState } from 'react';
import { Alert, Button, Hint, Label, TextInput } from '../primitives';
import { errorMessage } from '../../lib/api';
import { formatBytes, formatDate } from '../../lib/format';
import { isDesktopApp, pickFolder } from '../../lib/desktop';
import { isTerminal, jobPercent, ownApi, versionSizeLabel, type OwnFolder, type OwnJob, type OwnVersion } from '../../lib/own';
import { JobWarnings } from './JobWarnings';

const STATUS_TEXT: Record<OwnVersion['status'], string> = {
  running: 'Backing up…',
  complete: 'Complete',
  failed: 'Failed',
  deleting: 'Deleting…',
};

/**
 * The versions of one folder, newest first. Restore asks for a new or empty
 * folder and shows the restore job's progress; delete asks first.
 */
export function VersionsPanel({
  folder,
  jobs,
  track,
  onChanged,
}: {
  folder: OwnFolder;
  /** Latest answer per tracked job id. */
  jobs: Record<string, OwnJob | null>;
  track: (jobId: string, onDone?: (job: OwnJob) => void) => void;
  onChanged: () => void;
}) {
  const [versions, setVersions] = useState<OwnVersion[] | null>(null);
  const [error, setError] = useState('');
  const [restoring, setRestoring] = useState<OwnVersion | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [restoreJobId, setRestoreJobId] = useState<string | null>(null);
  const [restoredTo, setRestoredTo] = useState<string | null>(null);

  const load = async () => {
    setError('');
    try {
      setVersions(await ownApi.versions(folder.id, true));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    void load();
    // Reload when the folder's version count changes (a backup just finished).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folder.id, folder.versions.count]);

  const remove = async (version: OwnVersion) => {
    setBusy(true);
    setError('');
    try {
      await ownApi.deleteVersion(version.id);
      setDeleting(null);
      await load();
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const restoreJob = restoreJobId ? jobs[restoreJobId] ?? null : null;

  return (
    <div className="grid gap-3 border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">Versions</p>
        <Button variant="link" onClick={() => void load()}>
          Refresh
        </Button>
      </div>

      {versions === null && !error && <Hint>Loading versions…</Hint>}
      {versions !== null && versions.length === 0 && <Hint>No versions yet. Back up now to make the first one.</Hint>}

      {versions !== null && versions.length > 0 && (
        <ul aria-label={`Versions of ${folder.label || folder.path}`} className="grid list-none gap-2 p-0">
          {versions.map((version) => (
            <li key={version.id} className="grid gap-2 rounded-[10px] border border-line bg-panel px-3.5 py-2.5">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="font-semibold">{version.startedAt ? formatDate(version.startedAt) : 'Unknown date'}</span>
                <span className="text-[0.82rem] text-muted">
                  {STATUS_TEXT[version.status]} · {versionSizeLabel(version)}
                </span>
              </div>
              {version.status === 'complete' && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    className="min-h-9 px-3 py-1.5 text-sm"
                    onClick={() => {
                      setRestoring(restoring?.id === version.id ? null : version);
                      setRestoreJobId(null);
                      setRestoredTo(null);
                    }}
                  >
                    Restore…
                  </Button>
                  {deleting === version.id ? (
                    <span className="flex flex-wrap items-center gap-2 text-sm">
                      Delete this version? It can’t be undone.
                      <Button variant="danger" className="min-h-9 px-3 py-1.5 text-sm" disabled={busy} onClick={() => remove(version)}>
                        Yes, delete
                      </Button>
                      <Button variant="secondary" className="min-h-9 px-3 py-1.5 text-sm" disabled={busy} onClick={() => setDeleting(null)}>
                        Keep it
                      </Button>
                    </span>
                  ) : (
                    <Button variant="link" onClick={() => setDeleting(version.id)}>
                      Delete
                    </Button>
                  )}
                </div>
              )}
              {version.status === 'failed' && <Hint>This backup didn’t finish, so it can’t be restored.</Hint>}
              {restoring?.id === version.id && (
                <RestoreForm
                  onStart={async (targetDir) => {
                    setError('');
                    const { jobId } = await ownApi.restoreVersion(version.id, targetDir);
                    setRestoreJobId(jobId);
                    setRestoredTo(null);
                    track(jobId, (job) => {
                      if (job.state === 'done') setRestoredTo(targetDir);
                      onChanged();
                    });
                  }}
                  onCancel={() => setRestoring(null)}
                  progress={restoreJob}
                  restoredTo={restoredTo}
                />
              )}
            </li>
          ))}
        </ul>
      )}

      {error && (
        <Alert tone="error" role="alert">
          {error}
        </Alert>
      )}
    </div>
  );
}

function RestoreForm({
  onStart,
  onCancel,
  progress,
  restoredTo,
}: {
  onStart: (targetDir: string) => Promise<void>;
  onCancel: () => void;
  progress: OwnJob | null;
  restoredTo: string | null;
}) {
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const running = progress !== null && !isTerminal(progress);
  const percent = progress ? jobPercent(progress) : null;

  const browse = async () => {
    setBrowsing(true);
    setError('');
    try {
      const picked = await pickFolder(target.trim());
      if (picked) setTarget(picked);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBrowsing(false);
    }
  };

  const start = async () => {
    const path = target.trim();
    if (!path) {
      setError('Choose the folder to restore into first.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onStart(path);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  // Notes from the restore (links not restored, names renamed) show with the result.
  const notes = progress && isTerminal(progress) && progress.warnings.length > 0 ? (
    <JobWarnings warnings={progress.warnings} done={progress.state === 'done'} />
  ) : null;

  if (restoredTo) {
    return (
      <div className="grid gap-2">
        <Alert tone="ok" role="status">
          Restored to <span className="font-mono break-all">{restoredTo}</span>.
        </Alert>
        {notes}
      </div>
    );
  }

  return (
    <div className="grid gap-3 rounded-[10px] border border-line-strong bg-panel-soft p-3.5">
      <div className="grid gap-1.5">
        <Label htmlFor="restore-target">Restore into</Label>
        <div className="flex flex-wrap gap-2">
          <TextInput
            id="restore-target"
            className="min-w-0 flex-1 font-mono text-[0.92rem]"
            spellCheck={false}
            autoComplete="off"
            placeholder="/home/you/Restored/Photos"
            value={target}
            disabled={busy || running}
            onChange={(event) => setTarget(event.target.value)}
          />
          {isDesktopApp() && (
            <Button variant="secondary" disabled={browsing || busy || running} onClick={browse}>
              {browsing ? 'Opening…' : 'Browse…'}
            </Button>
          )}
        </div>
        <Hint>
          Pick a folder that is empty or doesn’t exist yet. LazyBackup won’t write over files you already have.
        </Hint>
      </div>

      {running && (
        <p role="status" aria-live="polite" className="text-sm">
          Restoring{percent !== null ? ` · ${percent}%` : '…'}
        </p>
      )}
      {progress?.state === 'failed' && (
        <Alert tone="error" role="alert">
          The restore didn’t finish{progress.error ? `: ${progress.error}` : '.'}
        </Alert>
      )}
      {notes}

      {!running && (
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={start}>
            {busy ? 'Starting…' : 'Restore here'}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      )}
      {error && (
        <Alert tone="error" role="alert">
          {error}
        </Alert>
      )}
    </div>
  );
}
