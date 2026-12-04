import { useState } from 'react';
import { api, errorMessage } from '../lib/api';
import { activityView, type ConnectionView } from '../lib/status';
import { Alert, Button, Card, cx, ProgressBar, type Tone } from './primitives';
import { CompactBrand } from './Shell';
import { UpdateAction } from './UpdateControls';
import { updateView, useLive } from '../lib/live';
import type { BroStatus } from '../lib/types';

const DOT: Record<ConnectionView['tone'], string> = {
  ok: 'bg-ok ring-ok-soft',
  warn: 'bg-warn ring-warn-soft',
  error: 'bg-danger ring-danger-soft',
};

const ALERT_TONE: Record<'warn' | 'error', Tone> = { warn: 'warn', error: 'error' };

/**
 * Top of the paired screens: connection health, what LazyBro is doing right now
 * (with download progress), the last check-in, and the retry / disconnect
 * actions that go with them.
 */
export function StatusHeader({
  status,
  view,
  compact = false,
  onDisconnect,
}: {
  status: BroStatus;
  view: ConnectionView;
  /** Smaller header for the sections after Overview: the status line and actions stay, the usage bar goes. */
  compact?: boolean;
  onDisconnect: () => void;
}) {
  const { refresh, desktopUpdate, inDesktopApp } = useLive();
  const [retrying, setRetrying] = useState(false);
  const [retryMsg, setRetryMsg] = useState('');
  const activity = activityView(status, view);
  const update = updateView(status, desktopUpdate, inDesktopApp);

  const retry = async () => {
    setRetrying(true);
    setRetryMsg('Checking…');
    try {
      await api('/api/sync', { method: 'POST' });
      setRetryMsg('Checked just now.');
    } catch (error) {
      setRetryMsg(errorMessage(error));
    } finally {
      setRetrying(false);
      await refresh();
    }
  };

  return (
    <div className="grid gap-4">
      <CompactBrand />
      {update.available && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-accent bg-accent-soft px-4 py-3">
          <p className="text-sm font-semibold text-ink">
            {update.latest ? `LazyBro ${update.latest} is available.` : 'A new version of LazyBro is available.'}
          </p>
          <UpdateAction update={update} />
        </div>
      )}
      <Card labelledBy="connection-title" className={cx(compact ? 'p-4 md:px-5 md:py-4' : 'p-5 md:p-6')}>
        <div className="flex items-center gap-2.5">
          <span aria-hidden="true" className={cx('size-2.5 shrink-0 rounded-full ring-4', DOT[view.tone])} />
          <p role="status" className="text-xs font-semibold tracking-wider text-muted uppercase">
            {view.kicker}
          </p>
        </div>
        <h1
          id="connection-title"
          className={cx(
            'mt-1.5 leading-tight font-semibold tracking-tight',
            compact ? 'text-lg md:text-xl' : 'text-2xl md:text-[1.7rem]'
          )}
        >
          {view.heroTitle}
        </h1>

        {!view.revoked && !compact && (
          <>
            <p className="mt-2 text-[0.95rem]">{view.usage.text}</p>
            <ProgressBar
              className="mt-2"
              value={view.usage.percent}
              label="Shared space used"
              valueText={view.usage.text}
              over={view.usage.over}
            />
          </>
        )}

        <div className={cx('grid gap-1.5 border-t border-line', compact ? 'mt-3 pt-3' : 'mt-4 pt-4')}>
          <p className={cx('font-semibold', compact && 'text-[0.95rem]')} aria-live="polite">
            {activity.activity}
          </p>
          {activity.progress !== null && (
            <ProgressBar
              className="my-1"
              value={activity.progress}
              label="Download progress"
              valueText={`${activity.progress}% downloaded`}
            />
          )}
          {!compact && <p className="text-sm text-muted">{activity.hint}</p>}
        </div>

        <p className="mt-3 text-sm text-muted">{view.lastCheckin}</p>

        {view.alert && (
          <Alert tone={ALERT_TONE[view.alert.tone]} className="mt-3">
            {view.alert.text}
          </Alert>
        )}

        {activity.retryAvailable && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button variant="secondary" disabled={retrying} onClick={retry}>
              Retry now
            </Button>
            <span role="status" aria-live="polite" className="text-sm text-muted">
              {retryMsg}
            </span>
          </div>
        )}

        {view.revoked && (
          <div className="mt-3">
            <Button variant="secondary" onClick={onDisconnect}>
              Disconnect
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}
