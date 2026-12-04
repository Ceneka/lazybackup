import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { updateView, useLive } from '../lib/live';
import { Alert, Button, Card, CardTitle, Hint } from './primitives';
import { UpdateAction } from './UpdateControls';

export function AboutCard({ onStopped }: { onStopped: () => void }) {
  const { status, desktopUpdate, inDesktopApp } = useLive();
  const [confirming, setConfirming] = useState(false);
  const [quitting, setQuitting] = useState(false);
  const [error, setError] = useState('');
  const update = updateView(status, desktopUpdate, inDesktopApp);
  const desktop = status?.desktop === true;
  const version = status?.version ? `v${status.version}` : 'unknown';

  const quit = async () => {
    setQuitting(true);
    setError('');
    try {
      await api('/api/quit', { method: 'POST' });
    } catch (err) {
      setError(errorMessage(err));
      setQuitting(false);
      return;
    }
    onStopped();
  };

  return (
    <Card labelledBy="about-title">
      <CardTitle id="about-title">About LazyBro</CardTitle>
      <div className="mt-3 grid gap-3">
        <p className="text-[0.95rem]">
          Version <span className="font-semibold">{version}</span>
        </p>
        {update.available ? (
          <div className="grid items-start gap-2">
            <p className="text-[0.95rem] font-semibold text-accent">
              {update.latest ? `New version ${update.latest} is available.` : 'A new version is available.'}
            </p>
            <UpdateAction update={update} />
          </div>
        ) : update.checked ? (
          <Hint>You’re up to date.</Hint>
        ) : null}
        <div className="grid gap-1">
          <p className="text-sm text-muted">Log file (for errors):</p>
          <code className="rounded-lg border border-line bg-panel-soft px-2.5 py-2 font-mono text-[0.84rem] break-all">
            {status?.logPath || 'unknown'}
          </code>
        </div>
      </div>

      <div className="mt-5 grid gap-3 border-t border-line pt-4">
        {!confirming ? (
          <div>
            <Button variant="secondary" onClick={() => setConfirming(true)}>
              Quit LazyBro
            </Button>
          </div>
        ) : (
          <div className="grid gap-3">
            <p className="text-sm">
              Quit LazyBro? Your friend&apos;s backups stop arriving until you open LazyBro again.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="danger" disabled={quitting} onClick={quit}>
                {quitting ? 'Quitting…' : 'Yes, quit LazyBro'}
              </Button>
              <Button variant="secondary" disabled={quitting} onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          </div>
        )}
        <Hint>
          {desktop
            ? 'Closing this window does not stop LazyBro — it keeps running in your tray. Quit it here or from the tray icon.'
            : 'Closing this browser tab does not stop LazyBro. Quit it here to stop it.'}
        </Hint>
        {error && (
          <Alert tone="error" role="alert">
            {error}
          </Alert>
        )}
      </div>
    </Card>
  );
}
