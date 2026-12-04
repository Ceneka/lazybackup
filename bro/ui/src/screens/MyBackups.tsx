import { useState } from 'react';
import { KeyWizard } from '../components/own/KeyWizard';
import { FolderCard } from '../components/own/FolderCard';
import { FolderForm } from '../components/own/FolderForm';
import { RecoverButton } from '../components/own/RecoverButton';
import { Alert, Button, Card, CardTitle, Hint, ProgressBar } from '../components/primitives';
import { errorMessage } from '../lib/api';
import { formatBytes } from '../lib/format';
import { useLive } from '../lib/live';
import {
  hostUsage,
  isActiveJob,
  keyNeedsSetup,
  latestFinishedBackup,
  ownApi,
  type FolderInput,
  type OwnFolder,
  type OwnJob,
  type OwnState,
} from '../lib/own';
import { useOwnState } from '../lib/own-state';
import { displayName } from '../lib/status';

/** The "My backups" section: the person's own folders, sent to their friend's host. */
export function MyBackups() {
  const { status } = useLive();
  const own = useOwnState({ live: true });
  return (
    <MyBackupsView
      state={own.state}
      loadError={own.error}
      jobs={own.jobs}
      track={own.track}
      reload={own.reload}
      fallbackHost={displayName(status?.config ?? { remoteLabel: null })}
    />
  );
}

export function MyBackupsView({
  state,
  loadError = '',
  jobs = {},
  track = () => {},
  reload = async () => {},
  fallbackHost = 'your friend',
}: {
  state: OwnState | null;
  loadError?: string;
  jobs?: Record<string, OwnJob | null>;
  track?: (jobId: string, onDone?: (job: OwnJob) => void) => void;
  reload?: () => Promise<void>;
  fallbackHost?: string;
}) {
  const [adding, setAdding] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState('');
  const [notice, setNotice] = useState('');

  if (!state) {
    return (
      <Card labelledBy="my-backups-title">
        <CardTitle id="my-backups-title">My backups</CardTitle>
        {loadError ? (
          <Alert tone="error" role="alert" className="mt-3">
            {loadError}
          </Alert>
        ) : (
          <Hint className="mt-3">Loading…</Hint>
        )}
      </Card>
    );
  }

  const host = state.host?.name?.trim() || fallbackHost;
  const keyReady = !keyNeedsSetup(state.key);
  // The key is created on first use, so "exists" can be true for a key never saved; the words follow what is missing.
  const blockedReason = !keyReady
    ? state.key.exists
      ? 'Save your backup key first, then backups can start.'
      : 'Set up your backup key first, then backups can start.'
    : !state.connected
      ? `${host} can’t be reached right now, so backups wait until it can.`
      : !state.host.acceptBackups
        ? `${host} paused backups, so new ones wait.`
        : '';

  const activeFor = (folder: OwnFolder): OwnJob | null => {
    const fromState = state.jobs.find((job) => job.kind === 'backup' && job.folderId === folder.id && isActiveJob(job));
    if (fromState) return fromState;
    for (const job of Object.values(jobs)) {
      if (job && job.kind === 'backup' && job.folderId === folder.id && isActiveJob(job)) return job;
    }
    return null;
  };

  /** The newest finished backup of a folder, from the agent's list and this page's tracked jobs. */
  const finishedFor = (folder: OwnFolder): OwnJob | null =>
    latestFinishedBackup([...state.jobs, ...Object.values(jobs)], folder.id);

  const addFolder = async (input: FolderInput | Partial<Pick<OwnFolder, 'label' | 'keep' | 'schedule'>>) => {
    setAddBusy(true);
    setAddError('');
    try {
      await ownApi.createFolder(input as FolderInput);
      setAdding(false);
      setNotice('Folder added. It will back up on its schedule, or press Back up now.');
      await reload();
    } catch (err) {
      setAddError(errorMessage(err));
    } finally {
      setAddBusy(false);
    }
  };

  return (
    <div className="grid gap-4 @3xl:gap-5">
      <HostCard host={state.host} name={host} connected={state.connected} />

      {/* Never resume at the check: the agent creates the key on the first read, so
          "a key exists" does not mean the person has seen or saved it. */}
      {!keyReady && <KeyWizard onDone={() => void reload()} />}

      <Card labelledBy="my-folders-title" className="grid gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle id="my-folders-title">Folders</CardTitle>
          {!adding && (
            <Button variant="secondary" onClick={() => setAdding(true)}>
              Add folder
            </Button>
          )}
        </div>
        <Hint>
          Your files are encrypted on this computer before they go to {host}. {host} can’t open them.
        </Hint>

        {notice && (
          <p role="status" aria-live="polite" className="text-sm text-muted">
            {notice}
          </p>
        )}

        {adding && (
          <FolderForm
            mode="add"
            busy={addBusy}
            error={addError}
            onSubmit={(input) => void addFolder(input)}
            onCancel={() => {
              setAdding(false);
              setAddError('');
            }}
          />
        )}

        {state.folders.length === 0 && !adding && (
          <Hint>Nothing here yet. Add a folder to start backing it up to {host}.</Hint>
        )}

        {/* After a reinstall the folders are on the host, not here: this key brings them back. */}
        {state.folders.length === 0 && !adding && state.key.exists && (
          <RecoverButton
            host={host}
            onResult={(message) => {
              setNotice(message);
              void reload();
            }}
          />
        )}
      </Card>

      {state.folders.map((folder) => (
        <FolderCard
          key={folder.id}
          folder={folder}
          hostName={host}
          blockedReason={blockedReason}
          activeJob={activeFor(folder)}
          finishedJob={finishedFor(folder)}
          jobs={jobs}
          track={track}
          onChanged={() => void reload()}
        />
      ))}
    </div>
  );
}

function HostCard({
  host,
  name,
  connected,
}: {
  host: OwnState['host'];
  name: string;
  connected: boolean;
}) {
  const usage = hostUsage(host);
  const over = usage.limit > 0 && usage.used > usage.limit;
  const heading =
    usage.limit > 0
      ? `On ${name}: ${formatBytes(usage.used)} of ${formatBytes(usage.limit)}`
      : `On ${name}: ${formatBytes(usage.used)} stored`;

  return (
    <Card labelledBy="host-usage-title" className="grid gap-3">
      <CardTitle id="host-usage-title">Space on {name}</CardTitle>
      <p className="text-[0.98rem] font-semibold">{heading}</p>
      {usage.limit > 0 && (
        <ProgressBar
          value={usage.percent}
          label={`Space used on ${name}`}
          valueText={`${formatBytes(usage.used)} of ${formatBytes(usage.limit)}`}
          over={over}
        />
      )}
      {!connected && (
        <Alert tone="warn">
          You’re not connected to {name} right now. Your copies already there are kept.
        </Alert>
      )}
      {connected && !host.acceptBackups && <Alert tone="warn">{name} paused backups. New ones wait until they turn them back on.</Alert>}
      {over && <Alert tone="error">Over the space {name} agreed to keep for you. Remove a folder or an old version.</Alert>}
    </Card>
  );
}
