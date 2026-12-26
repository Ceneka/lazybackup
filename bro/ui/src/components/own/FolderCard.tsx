import { useId, useState } from 'react';
import { Alert, Button, Hint, ProgressBar, Switch, Tag } from '../primitives';
import { errorMessage, ApiError } from '../../lib/api';
import { formatBytes, timeAgo, timeUntil } from '../../lib/format';
import { keepText, scheduleText } from '../../lib/schedule';
import {
  BUSY_FOLDER_MESSAGE,
  folderTitle,
  isActiveJob,
  isRecoveredPaused,
  jobPercent,
  KEY_BACKUP_REQUIRED,
  ownApi,
  retryText,
  type OwnFolder,
  type OwnJob,
  type RemoteCopies,
} from '../../lib/own';
import { FolderForm } from './FolderForm';
import { JobWarnings } from './JobWarnings';
import { RemoveFolder } from './RemoveFolder';
import { VersionsPanel } from './VersionsPanel';

export function FolderCard({
  folder,
  hostName,
  blockedReason,
  activeJob,
  finishedJob,
  jobs,
  track,
  onChanged,
}: {
  folder: OwnFolder;
  hostName: string;
  /** Why a backup can't start right now (no key yet, paused, offline). Empty when it can. */
  blockedReason: string;
  /** The backup of this folder that is queued or running, if any. */
  activeJob: OwnJob | null;
  /** The newest finished backup of this folder; its warnings show on the card. */
  finishedJob?: OwnJob | null;
  jobs: Record<string, OwnJob | null>;
  track: (jobId: string, onDone?: (job: OwnJob) => void) => void;
  onChanged: () => void;
}) {
  const titleId = useId();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  // From the moment a backup is queued until it finishes, even before the first poll shows it.
  const [starting, setStarting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showVersions, setShowVersions] = useState(false);

  const title = folderTitle(folder);
  const running = activeJob !== null && isActiveJob(activeJob);
  const percent = running && activeJob ? jobPercent(activeJob) : null;

  const backUpNow = async (acceptEmpty = false) => {
    setBusy(true);
    setActionError('');
    try {
      const { jobId } = await ownApi.startBackup(folder.id, acceptEmpty);
      setStarting(true);
      track(jobId, () => {
        setStarting(false);
        onChanged();
      });
      onChanged();
    } catch (err) {
      const keyMissing = err instanceof ApiError && err.code === KEY_BACKUP_REQUIRED;
      setActionError(keyMissing ? 'Save your backup key first. It’s at the top of this page.' : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleAutomatic = async (enabled: boolean) => {
    setBusy(true);
    setActionError('');
    try {
      await ownApi.updateFolder(folder.id, { enabled });
      onChanged();
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async (patch: Partial<Pick<OwnFolder, 'label' | 'keep' | 'schedule'>>) => {
    setSaving(true);
    setEditError('');
    try {
      await ownApi.updateFolder(folder.id, patch);
      setEditing(false);
      onChanged();
    } catch (err) {
      setEditError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (remote: RemoteCopies) => {
    setBusy(true);
    setRemoveError('');
    try {
      await ownApi.deleteFolder(folder.id, remote);
      onChanged();
    } catch (err) {
      const isBusy = err instanceof ApiError && err.code === 'busy';
      setRemoveError(isBusy ? BUSY_FOLDER_MESSAGE : errorMessage(err));
      setBusy(false);
    }
  };

  const lastBackup = folder.lastRunAt ? timeAgo(folder.lastRunAt) : 'not yet';
  const retry = retryText(folder);
  const nextBackup = !folder.enabled
    ? 'Automatic backups are off'
    : retry ?? (folder.nextDueAt ? timeUntil(folder.nextDueAt) : 'Soon');
  const recoveredPaused = isRecoveredPaused(folder);

  return (
    <article aria-labelledby={titleId} className="grid gap-4 rounded-2xl border border-line bg-panel p-5 shadow-card">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid min-w-0 gap-1">
          <h3 id={titleId} className="text-lg font-semibold break-words">
            {title}
          </h3>
          <p className="font-mono text-[0.8rem] break-all text-muted">{folder.path}</p>
        </div>
        {!folder.enabled && <Tag>Paused</Tag>}
      </header>

      <dl className="grid gap-x-6 gap-y-2 text-[0.92rem] sm:grid-cols-2">
        <Row label="Schedule" value={scheduleText(folder.schedule)} />
        <Row label="Keeps" value={keepText(folder.keep)} />
        <Row label="Last backup" value={lastBackup} />
        <Row label="Next backup" value={nextBackup} />
        <Row
          label="Stored on the host"
          value={
            folder.versions.count > 0
              ? `${folder.versions.count} ${folder.versions.count === 1 ? 'version' : 'versions'} · ${formatBytes(folder.versions.bytes)}`
              : 'Nothing yet'
          }
        />
      </dl>

      {recoveredPaused && (
        <Alert tone="warn">
          <p className="font-semibold">Paused: check the folder path and turn it on.</p>
          <p className="mt-1">
            LazyBro found this folder on {hostName} after a reinstall. Check that {folder.path} is still the right
            folder, then turn on Back up automatically below.
          </p>
        </Alert>
      )}

      {folder.lastError && (
        <Alert tone="warn">
          <p>The last backup didn’t finish: {folder.lastError}</p>
          {folder.lastErrorCode === 'source_empty' && !running && (
            <div className="mt-3 grid justify-items-start gap-2">
              <p>
                Only do this if you emptied the folder yourself. New versions will be empty, and older ones are removed
                as usual once there are more than you keep.
              </p>
              <Button
                variant="secondary"
                disabled={busy || starting || blockedReason !== ''}
                onClick={() => void backUpNow(true)}
              >
                Back up the empty folder
              </Button>
            </div>
          )}
        </Alert>
      )}

      {folder.lastWarning && <Alert tone="warn">{folder.lastWarning}</Alert>}

      {finishedJob && finishedJob.warnings.length > 0 && (
        <JobWarnings warnings={finishedJob.warnings} done={finishedJob.state === 'done'} />
      )}

      {running && (
        <div className="grid gap-1.5">
          <p role="status" aria-live="polite" className="text-sm font-semibold">
            Backing up{activeJob?.phase ? ` · ${activeJob.phase}` : ''}
            {percent !== null ? ` · ${percent}%` : '…'}
          </p>
          {percent !== null && <ProgressBar value={percent} label={`Backup progress for ${title}`} valueText={`${percent}%`} />}
        </div>
      )}

      {blockedReason && !running && <Hint>{blockedReason}</Hint>}

      {!editing && (
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || starting || running || blockedReason !== ''} onClick={() => void backUpNow()}>
            {busy ? 'Starting…' : running || starting ? 'Backing up…' : 'Back up now'}
          </Button>
          <Button variant="secondary" onClick={() => setEditing(true)}>
            Edit
          </Button>
          <Button variant="secondary" aria-expanded={showVersions} onClick={() => setShowVersions((open) => !open)}>
            {showVersions ? 'Hide versions' : 'Versions'}
          </Button>
          <Button variant="link" onClick={() => setRemoving((open) => !open)}>
            Remove
          </Button>
        </div>
      )}

      {actionError && (
        <Alert tone="error" role="alert">
          {actionError}
        </Alert>
      )}

      {!editing && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <Switch
            checked={folder.enabled}
            disabled={busy}
            onChange={toggleAutomatic}
            labelledBy={`${titleId}-auto`}
          />
          <span id={`${titleId}-auto`}>Back up automatically</span>
        </div>
      )}

      {editing && (
        <FolderForm
          mode="edit"
          folder={folder}
          busy={saving}
          error={editError}
          onSubmit={(patch) => void saveEdit(patch as Partial<Pick<OwnFolder, 'label' | 'keep' | 'schedule'>>)}
          onCancel={() => {
            setEditing(false);
            setEditError('');
          }}
        />
      )}

      {removing && (
        <RemoveFolder
          title={title}
          hostName={hostName}
          copies={folder.versions.count}
          busy={busy}
          error={removeError}
          onRemove={remove}
          onCancel={() => setRemoving(false)}
        />
      )}

      {showVersions && <VersionsPanel folder={folder} jobs={jobs} track={track} onChanged={onChanged} />}
    </article>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-[0.8rem] font-semibold tracking-wide text-muted uppercase">{label}</dt>
      <dd className="m-0">{value}</dd>
    </div>
  );
}
