import { useState } from 'react';
import { errorMessage } from '../lib/api';
import { installUpdate } from '../lib/desktop';
import { useLive, type UpdateView } from '../lib/live';
import { Alert, Button, cx } from './primitives';

/**
 * Desktop: "Install update" behind a confirm step. Browser: a link to the
 * release download. Renders nothing when no update is available.
 */
export function UpdateAction({ update, className }: { update: UpdateView; className?: string }) {
  const { refreshDesktopUpdate } = useLive();
  const [confirming, setConfirming] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState('');

  if (!update.available) return null;
  const version = update.latest ? ` ${update.latest}` : '';

  if (!update.inApp) {
    if (!update.downloadUrl) return null;
    return (
      <a
        href={update.downloadUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={cx(
          'inline-flex min-h-11 items-center rounded-xl bg-accent px-4 py-2 font-semibold text-accent-ink no-underline hover:brightness-110',
          className
        )}
      >
        Download version{version || ' update'}
      </a>
    );
  }

  if (!confirming) {
    return (
      <div className={cx('flex flex-wrap items-center gap-2', className)}>
        <Button onClick={() => setConfirming(true)}>Install update{version}</Button>
      </div>
    );
  }

  return (
    <div className={cx('grid gap-2', className)}>
      <p className="text-sm text-ink">
        Install version{version || ' the new version'} now? Backups stop moving while LazyBro updates.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={installing}
          onClick={async () => {
            setInstalling(true);
            setError('');
            try {
              await installUpdate();
            } catch (err) {
              setError(errorMessage(err));
              setInstalling(false);
              return;
            }
            setInstalling(false);
            setConfirming(false);
            await refreshDesktopUpdate();
          }}
        >
          {installing ? 'Installing…' : 'Yes, install'}
        </Button>
        <Button variant="secondary" disabled={installing} onClick={() => setConfirming(false)}>
          Not now
        </Button>
      </div>
      {error && (
        <Alert tone="error" role="alert">
          {error}
        </Alert>
      )}
    </div>
  );
}
