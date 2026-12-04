import { useState } from 'react';
import { Alert, Button } from '../primitives';
import { errorMessage } from '../../lib/api';
import { ownApi, recoverySummary } from '../../lib/own';

/**
 * Looks on the friend's LazyBackup for folders and backups this key can open, and
 * brings them back into the list. Used after a reinstall, once the key is here. The
 * result text goes to `onResult`, which shows it where the page keeps its notices.
 */
export function RecoverButton({ host, onResult }: { host: string; onResult: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const look = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await ownApi.recover();
      onResult(recoverySummary(result, host) ?? '');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-2">
      <div>
        <Button variant="secondary" disabled={busy} onClick={look}>
          {busy ? 'Looking…' : `Look for my backups on ${host}`}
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
