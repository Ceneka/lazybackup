import { useEffect, useRef, useState } from 'react';
import { FolderPicker } from '../components/FolderPicker';
import { KeyCard } from '../components/own/KeyCard';
import { Alert, Button, Card, CardTitle, Hint, Label, SelectInput, Switch, TextInput } from '../components/primitives';
import { api, errorMessage } from '../lib/api';
import { copyText } from '../lib/copy';
import { formatBytes } from '../lib/format';
import { useLive } from '../lib/live';
import {
  CUSTOM_MB_MAX,
  CUSTOM_MB_MIN,
  CUSTOM_SPEED,
  customSpeedText,
  customSpeedToKbps,
  SPEED_PRESETS,
  speedSavedMessage,
  speedSelectValue,
} from '../lib/speed';
import { autostartHint, displayName, folderLocked, localName } from '../lib/status';

export function Settings({
  disconnectSignal,
  onDisconnected,
}: {
  /** Bumped by the status header's Disconnect button: opens the danger zone. */
  disconnectSignal: number;
  onDisconnected: () => void;
}) {
  return (
    <>
      <FolderCard />
      <div className="grid gap-4 @2xl:grid-cols-2">
        <AutostartCard />
        <SpeedCard />
      </div>
      <NameCard />
      <KeyCard />
      <DisconnectCard signal={disconnectSignal} onDisconnected={onDisconnected} />
    </>
  );
}

function FolderCard() {
  const { status, refresh } = useLive();
  const [picking, setPicking] = useState(false);
  const [folder, setFolder] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const config = status?.config;
  const shareDir = config?.shareDir ?? '…';
  const diskFree = typeof status?.diskFreeBytes === 'number' ? status.diskFreeBytes : null;
  const locked = folderLocked(status ?? { objects: [] });

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(''), 6000);
    return () => window.clearTimeout(timer);
  }, [note]);

  const openPicker = () => {
    setError('');
    setFolder(config?.shareDir ?? '');
    setPicking(true);
  };

  const copyPath = async () => {
    const ok = await copyText(shareDir);
    setNote(ok ? 'Copied.' : 'Press Ctrl/Cmd+C to copy the path above.');
  };

  const save = async () => {
    const value = folder.trim();
    setError('');
    if (!value) {
      setError('Choose a folder first.');
      return;
    }
    setSaving(true);
    try {
      await api('/api/config', { method: 'POST', body: { shareDir: value } });
      setPicking(false);
      setNote('Folder saved.');
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card labelledBy="folder-title">
      <div className="flex items-center justify-between gap-3">
        <CardTitle id="folder-title">Folder</CardTitle>
        {!picking && (
          <Button variant="link" onClick={openPicker}>
            Change
          </Button>
        )}
      </div>
      <p className="mt-3 rounded-lg border border-line bg-panel-soft px-3 py-2 font-mono text-[0.86rem] break-all">
        {shareDir}
      </p>
      <Hint className="mt-2">Your friend’s backups are stored here. Don’t put your own files in this folder.</Hint>
      {diskFree !== null && (
        <Hint className="mt-1">Free space on this disk: {formatBytes(diskFree)}.</Hint>
      )}
      {locked && (
        <Hint className="mt-1">
          Changing folders is locked while backups are stored here. Disconnect first if you need to change it.
        </Hint>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={copyPath}>
          Copy folder path
        </Button>
        {note && (
          <span role="status" aria-live="polite" className="text-sm text-muted">
            {note}
          </span>
        )}
      </div>

      {picking && (
        <div className="mt-5 grid gap-4 border-t border-line pt-5">
          <Hint>Pick a folder with enough free space. Backups already stored here can’t be moved automatically.</Hint>
          <FolderPicker id="settings-folder" value={folder} onChange={setFolder} onError={setError} />
          <div className="flex flex-wrap gap-2">
            <Button disabled={saving} onClick={save}>
              {saving ? 'Saving…' : 'Use this folder'}
            </Button>
            <Button variant="secondary" disabled={saving} onClick={() => setPicking(false)}>
              Cancel
            </Button>
          </div>
          {error && (
            <Alert tone="error" role="alert">
              {error}
            </Alert>
          )}
        </div>
      )}
    </Card>
  );
}

function AutostartCard() {
  const { status, refresh } = useLive();
  const autostart = status?.autostart;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError('');
    try {
      await api('/api/autostart', { method: 'POST', body: { enabled } });
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card labelledBy="autostart-label-title" className="grid content-start gap-3">
      <div className="flex items-start gap-3">
        {autostart?.supported === true && (
          <Switch checked={autostart.enabled === true} disabled={busy} onChange={toggle} labelledBy="autostart-label" />
        )}
        <div className="grid gap-0.5">
          <p id="autostart-label" className="text-[0.95rem] font-semibold">
            Start LazyBro when I log in
          </p>
          <Hint>{autostartHint(autostart)}</Hint>
        </div>
      </div>
      {error && (
        <Alert tone="error" role="alert">
          {error}
        </Alert>
      )}
    </Card>
  );
}

function SpeedCard() {
  const { status, refresh } = useLive();
  const kbps = Number(status?.config.maxTransferKBps) || 0;
  const [choice, setChoice] = useState(speedSelectValue(kbps));
  const [custom, setCustom] = useState(customSpeedText(kbps));
  const [dirty, setDirty] = useState(false);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const cardRef = useRef<HTMLDivElement | null>(null);

  // Follow the stored limit, but never overwrite a half-made choice.
  useEffect(() => {
    if (dirty) return;
    if (cardRef.current?.contains(document.activeElement)) return;
    setChoice(speedSelectValue(kbps));
    setCustom(customSpeedText(kbps));
  }, [kbps, dirty]);

  const save = async () => {
    let next: number;
    if (choice === CUSTOM_SPEED) {
      const converted = customSpeedToKbps(custom);
      if (converted === null) {
        setMessage(`Enter a speed between ${CUSTOM_MB_MIN} and ${CUSTOM_MB_MAX} MB/s.`);
        return;
      }
      next = converted;
    } else {
      next = Number(choice);
    }
    setSaving(true);
    try {
      await api('/api/config', { method: 'POST', body: { maxTransferKBps: next } });
      setDirty(false);
      setMessage(speedSavedMessage(next));
      await refresh();
    } catch (err) {
      setMessage(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card labelledBy="speed-title" className="grid content-start gap-3">
      <div ref={cardRef} className="grid gap-3">
        <CardTitle id="speed-title">Transfer speed</CardTitle>
        <Hint>Limit how much of your internet your friend’s backups use.</Hint>
        <div className="grid gap-1.5">
          <Label htmlFor="speed-select">Speed</Label>
          <SelectInput
            id="speed-select"
            value={choice}
            onChange={(event) => {
              setDirty(true);
              setChoice(event.target.value);
            }}
          >
            {SPEED_PRESETS.map((preset) => (
              <option key={preset.kbps} value={String(preset.kbps)}>
                {preset.label}
              </option>
            ))}
            <option value={CUSTOM_SPEED}>Custom</option>
          </SelectInput>
        </div>
        {choice === CUSTOM_SPEED && (
          <div className="grid gap-1.5">
            <Label htmlFor="speed-custom">Custom limit in MB/s</Label>
            <TextInput
              id="speed-custom"
              type="number"
              min={CUSTOM_MB_MIN}
              max={CUSTOM_MB_MAX}
              step={0.1}
              inputMode="decimal"
              value={custom}
              onChange={(event) => {
                setDirty(true);
                setCustom(event.target.value);
              }}
            />
          </div>
        )}
        <div>
          <Button variant="secondary" disabled={saving} onClick={save}>
            Save speed
          </Button>
        </div>
        {message && (
          <p role="status" aria-live="polite" className="text-sm text-muted">
            {message}
          </p>
        )}
      </div>
    </Card>
  );
}

function NameCard() {
  const { status, refresh } = useLive();
  const config = status?.config;
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const value = name.trim();
    setError('');
    if (!value) {
      setError('Add your name first.');
      return;
    }
    setSaving(true);
    try {
      await api('/api/config', { method: 'POST', body: { label: value } });
      setEditing(false);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card labelledBy="name-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p id="name-title">
          Your name: <strong>{config ? localName(config) : 'you'}</strong>
        </p>
        {!editing && (
          <Button
            variant="link"
            onClick={() => {
              const saved = (config?.label || '').trim();
              setName(saved === 'LazyBro' ? '' : saved);
              setError('');
              setEditing(true);
            }}
          >
            Change name
          </Button>
        )}
      </div>
      {editing && (
        <div className="mt-4 grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="name-input">Your name</Label>
            <TextInput
              id="name-input"
              maxLength={80}
              autoComplete="given-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <Hint>Your friend may still see your old name until you connect again.</Hint>
          <div className="flex flex-wrap gap-2">
            <Button disabled={saving} onClick={save}>
              Save name
            </Button>
            <Button variant="secondary" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
          {error && (
            <Alert tone="error" role="alert">
              {error}
            </Alert>
          )}
        </div>
      )}
    </Card>
  );
}

function DisconnectCard({ signal, onDisconnected }: { signal: number; onDisconnected: () => void }) {
  const { status } = useLive();
  const name = displayName(status?.config ?? { remoteLabel: null });
  const ownFolders = status?.own?.folders ?? 0;
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState(false);
  const [deleteMine, setDeleteMine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const boxRef = useRef<HTMLDetailsElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (signal === 0) return;
    setOpen(true);
    setArmed(true);
    setError('');
    boxRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    confirmRef.current?.focus();
  }, [signal]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      const body = ownFolders > 0 ? { confirm: true, deleteMyBackups: deleteMine } : { confirm: true };
      await api('/api/unpair', { method: 'POST', body });
      setArmed(false);
      setOpen(false);
      onDisconnected();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details
      ref={boxRef}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="rounded-2xl border border-line bg-panel p-5 shadow-card"
    >
      <summary className="cursor-pointer list-none text-[0.92rem] font-semibold text-muted [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="inline-block w-4.5 font-bold">
          {open ? '–' : '+'}
        </span>
        Disconnect from {name}
      </summary>
      <div className="mt-4 grid gap-3 border-t border-line pt-4 text-sm text-muted">
        <p>
          This deletes the encrypted copies of your friend’s backups stored on this computer and stops sharing your
          folder. The folder itself stays where it is. Ask your friend first — they may still need those copies.
        </p>
        {!armed && (
          <div>
            <Button variant="danger" onClick={() => setArmed(true)}>
              Disconnect
            </Button>
          </div>
        )}
        {armed && (
          <div className="grid gap-3 text-ink">
            {ownFolders > 0 && (
              <label className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  className="mt-1 size-4"
                  checked={deleteMine}
                  disabled={busy}
                  onChange={(event) => setDeleteMine(event.target.checked)}
                />
                <span>
                  Also delete my backups stored on {name}. Without this, they stay there and you can’t reach them from here.
                </span>
              </label>
            )}
            <p>Are you sure? This can’t be undone without a new invite.</p>
            <div className="flex flex-wrap gap-2">
              <Button ref={confirmRef} variant="danger" disabled={busy} onClick={confirm}>
                {busy ? 'Disconnecting…' : 'Yes, disconnect'}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => setArmed(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        {error && (
          <Alert tone="error" role="alert">
            {error}
          </Alert>
        )}
      </div>
    </details>
  );
}
