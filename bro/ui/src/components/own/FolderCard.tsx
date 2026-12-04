import { useId, useState } from 'react';
import { Alert, Button, Hint, ProgressBar, Switch, Tag } from '../primitives';
import { errorMessage, ApiError } from '../../lib/api';
import { formatBytes, timeAgo, timeUntil } from '../../lib/format';
import { keepText, scheduleText } from '../../lib/schedule';
import { folderTitle, isActiveJob, jobPercent, KEY_BACKUP_REQUIRED, ownApi, type OwnFolder, type OwnJob } from '../../lib/own';
import { FolderForm } from './FolderForm';
import { VersionsPanel } from './VersionsPanel';

export function FolderCard({
  folder,
  hostName,
  blockedReason,
  activeJob,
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
  jobs: Record<string, OwnJob | null>;
  track: (jobId: string, onDone?: (job: OwnJob) => void) => void;
  onChanged: () => void;
}) {
  const titleId = useId();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const [removing, setRemoving] = useState(false);
  const [deleteRemote, setDeleteRemote] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [busy, setBusy] = useState(false);
  // From the moment a backup is queued until it finishes, even before the first poll shows it.
  const [starting, setStarting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [showVersions, setShowVersions] = useState(false);

  const title = folderTitle(folder);
  const running = activeJob !== null && isActiveJob(activeJob);
  const percent = running && activeJob ? jobPercent(activeJob) : null;

  const backUpNow = async () => {
    setBusy(true);
    setActionError('');
    try {
      const { jobId } = await ownApi.startBackup(folder.id);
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

  const remove = async () => {
    setBusy(true);
    setRemoveError('');
    try {
      await ownApi.deleteFolder(folder.id, deleteRemote);
      onChanged();
    } catch (err) {
      setRemoveError(errorMessage(err));
      setBusy(false);
    }
  };

  const lastBackup = folder.lastRunAt ? timeAgo(folder.lastRunAt) : 'not yet';
  const nextBackup = !folder.enabled ? 'Automatic backups are off' : folder.nextDueAt ? timeUntil(folder.nextDueAt) : 'Soon';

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

      {folder.lastError && (
        <Alert tone="warn">The last backup didn’t finish: {folder.lastError}</Alert>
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
          <Button disabled={busy || starting || running || blockedReason !== ''} onClick={backUpNow}>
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
        <div className="grid gap-3 rounded-[10px] border border-danger bg-danger-soft p-4 text-sm">
          <p className="font-semibold">Remove “{title}” from LazyBro?</p>
          <p>This folder stops backing up. Your files on this computer aren’t touched.</p>
          <label className="flex items-start gap-2.5">
            <input
              type="checkbox"
              className="mt-1 size-4"
              checked={deleteRemote}
              onChange={(event) => setDeleteRemote(event.target.checked)}
            />
            <span>Also delete its copies on {hostName}. Without this, they stay there and you can’t see them here.</span>
          </label>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" disabled={busy} onClick={remove}>
              {busy ? 'Removing…' : 'Remove folder'}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => setRemoving(false)}>
              Keep it
            </Button>
          </div>
          {removeError && (
            <Alert tone="error" role="alert">
              {removeError}
            </Alert>
          )}
        </div>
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
