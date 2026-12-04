import { useId, useState } from 'react';
import { Alert, Button } from '../primitives';
import type { RemoteCopies } from '../../lib/own';

type CopiesChoice = 'delete' | 'keep';

/**
 * The remove dialog. A folder with copies on the host must say what happens to them:
 * delete them there, or keep them there and bring them back later with recovery. A
 * folder without copies is removed as it is. `onRemove` gets the choice to send.
 */
export function RemoveFolder({
  title,
  hostName,
  copies,
  busy,
  error,
  onRemove,
  onCancel,
}: {
  title: string;
  hostName: string;
  /** Versions this folder has on the host (0 when it has none). */
  copies: number;
  busy: boolean;
  error: string;
  onRemove: (remote: RemoteCopies) => void;
  onCancel: () => void;
}) {
  const groupId = useId();
  const [choice, setChoice] = useState<CopiesChoice>('delete');
  const hasCopies = copies > 0;
  const remote: RemoteCopies = hasCopies ? choice : 'none';

  return (
    <div className="grid gap-3 rounded-[10px] border border-danger bg-danger-soft p-4 text-sm">
      <p className="font-semibold">Remove “{title}” from LazyBro?</p>
      <p>This folder stops backing up. Your files on this computer aren’t touched.</p>
      {hasCopies ? (
        <div role="radiogroup" aria-label={`Its backups on ${hostName}`} className="grid gap-2">
          <CopiesOption
            name={groupId}
            checked={choice === 'delete'}
            onSelect={() => setChoice('delete')}
            label={`Remove and delete its backups on ${hostName}`}
            hint="Frees the space they use there. This can’t be undone."
          />
          <CopiesOption
            name={groupId}
            checked={choice === 'keep'}
            onSelect={() => setChoice('keep')}
            label={`Remove from this list but keep the backups on ${hostName}`}
            hint={`They stay on ${hostName}. Use “Look for my backups” in Settings → Your backup key to bring them back.`}
          />
        </div>
      ) : (
        <p>It has no backups on {hostName}.</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" disabled={busy} onClick={() => onRemove(remote)}>
          {busy ? 'Removing…' : 'Remove folder'}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          Keep it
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

function CopiesOption({
  name,
  checked,
  onSelect,
  label,
  hint,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  label: string;
  hint: string;
}) {
  return (
    <label className="flex items-start gap-2.5">
      <input type="radio" name={name} className="mt-1 size-4" checked={checked} onChange={onSelect} />
      <span className="grid gap-0.5">
        <span className="font-semibold">{label}</span>
        <span className="text-muted">{hint}</span>
      </span>
    </label>
  );
}
