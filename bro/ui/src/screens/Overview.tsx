import { useMemo, useState } from 'react';
import { OwnSummaryCard } from '../components/own/OwnSummaryCard';
import { Button, Card, CardTitle, Hint } from '../components/primitives';
import { formatBytes, formatDate } from '../lib/format';
import { useLive } from '../lib/live';
import { BACKUP_PREVIEW_COUNT, backupsSummary, backupsView, displayName } from '../lib/status';

export function Overview({ onOpenMyBackups }: { onOpenMyBackups: () => void }) {
  const { status } = useLive();
  const [expanded, setExpanded] = useState(false);
  const view = useMemo(() => backupsView(status?.objects), [status?.objects]);
  const shown = expanded ? view.sorted : view.sorted.slice(0, BACKUP_PREVIEW_COUNT);
  const name = displayName(status?.config ?? { remoteLabel: null });

  return (
    <>
      <OwnSummaryCard onOpen={onOpenMyBackups} />

      <Card labelledBy="backups-title">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <CardTitle id="backups-title">Stored backups</CardTitle>
          <Hint className="text-[0.92rem]">{backupsSummary(view)}</Hint>
        </div>

        {view.count === 0 ? (
          <Hint className="mt-4">Your friend’s backups will appear here after their next backup.</Hint>
        ) : (
          <ul aria-labelledby="backups-title" className="mt-4 grid list-none gap-2 p-0">
            {shown.map((object) => (
              <li key={object.key} className="grid gap-1 rounded-[10px] border border-line bg-panel-soft px-3.5 py-2.5">
                <span className="font-mono text-[0.84rem] break-all">{object.key}</span>
                <span className="flex flex-wrap gap-x-4 gap-y-0.5 text-[0.8rem] text-muted">
                  <span>{formatBytes(object.size)}</span>
                  <span>Received {formatDate(object.mtime)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}

        {view.sorted.length > BACKUP_PREVIEW_COUNT && (
          <div className="mt-4">
            <Button variant="secondary" onClick={() => setExpanded((open) => !open)}>
              {expanded ? 'Show fewer' : `Show all ${view.sorted.length}`}
            </Button>
          </div>
        )}
      </Card>

      <Card labelledBy="folder-info-title">
        <CardTitle id="folder-info-title">About this folder</CardTitle>
        <div className="mt-3 grid gap-2.5 text-[0.95rem]">
          <p>Everything {name} stores here is encrypted. You can’t open it.</p>
          <p>
            This folder holds {name}’s encrypted backups. <strong>Don’t put your own files in it</strong>: LazyBro
            doesn’t back up your files, so they aren’t protected.
          </p>
          <Hint>Restores and new backups only move while LazyBro is running.</Hint>
        </div>
      </Card>
    </>
  );
}
