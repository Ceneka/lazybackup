import { useState } from 'react';
import { Alert, Button, Hint, Label, TextInput, cx } from '../primitives';
import { errorMessage } from '../../lib/api';
import { isDesktopApp, pickFolder } from '../../lib/desktop';
import type { FolderInput, OwnFolder, Schedule } from '../../lib/own';
import {
  DEFAULT_KEEP,
  KEEP_MAX,
  KEEP_MIN,
  defaultDraft,
  draftToSchedule,
  parseKeep,
  type ScheduleDraft,
} from '../../lib/schedule';

/**
 * Add or edit an own-backup folder. The parent saves: this only validates the
 * fields and hands over a clean FolderInput (add) or the changed fields (edit).
 */
export function FolderForm({
  mode,
  folder,
  busy = false,
  error = '',
  onSubmit,
  onCancel,
}: {
  mode: 'add' | 'edit';
  folder?: OwnFolder;
  busy?: boolean;
  error?: string;
  onSubmit: (input: FolderInput | Partial<Pick<OwnFolder, 'label' | 'keep' | 'schedule'>>) => void;
  onCancel: () => void;
}) {
  const [path, setPath] = useState('');
  const [label, setLabel] = useState(folder?.label ?? '');
  const [keep, setKeep] = useState(String(folder?.keep ?? DEFAULT_KEEP));
  const [draft, setDraft] = useState<ScheduleDraft>(defaultDraft(folder?.schedule));
  const [problem, setProblem] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const desktop = isDesktopApp();

  const browse = async () => {
    setBrowsing(true);
    setProblem('');
    try {
      const picked = await pickFolder(path.trim());
      if (picked) setPath(picked);
    } catch (err) {
      setProblem(errorMessage(err));
    } finally {
      setBrowsing(false);
    }
  };

  const submit = () => {
    setProblem('');
    if (mode === 'add' && path.trim() === '') {
      setProblem('Choose the folder to back up first.');
      return;
    }
    const keepResult = parseKeep(keep);
    if ('error' in keepResult) {
      setProblem(keepResult.error);
      return;
    }
    const scheduleResult = draftToSchedule(draft);
    if ('error' in scheduleResult) {
      setProblem(scheduleResult.error);
      return;
    }
    const schedule: Schedule = scheduleResult.schedule;
    const cleanLabel = label.trim();
    if (mode === 'add') {
      onSubmit({ path: path.trim(), label: cleanLabel, keep: keepResult.keep, schedule });
    } else {
      onSubmit({ label: cleanLabel, keep: keepResult.keep, schedule });
    }
  };

  const shownError = problem || error;

  return (
    <form
      className="grid gap-4 rounded-2xl border border-line-strong bg-panel-soft p-4 md:p-5"
      aria-label={mode === 'add' ? 'Add a folder' : 'Edit folder'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {mode === 'add' && (
        <div className="grid gap-1.5">
          <Label htmlFor="own-folder-path">Folder to back up</Label>
          <div className="flex flex-wrap gap-2">
            <TextInput
              id="own-folder-path"
              className="min-w-0 flex-1 font-mono text-[0.92rem]"
              spellCheck={false}
              autoComplete="off"
              placeholder="/home/you/Documents/Photos"
              value={path}
              onChange={(event) => setPath(event.target.value)}
            />
            {desktop && (
              <Button variant="secondary" disabled={browsing || busy} onClick={browse}>
                {browsing ? 'Opening…' : 'Browse…'}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="grid gap-1.5">
        <Label htmlFor="own-folder-label">Name (optional)</Label>
        <TextInput
          id="own-folder-label"
          maxLength={80}
          placeholder="Photos"
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>

      <ScheduleField draft={draft} onChange={setDraft} />

      <div className="grid gap-1.5">
        <Label htmlFor="own-folder-keep">Versions to keep</Label>
        <div className="flex flex-wrap items-center gap-2">
          <TextInput
            id="own-folder-keep"
            type="number"
            inputMode="numeric"
            min={KEEP_MIN}
            max={KEEP_MAX}
            className="w-24"
            value={keep}
            onChange={(event) => setKeep(event.target.value)}
          />
          <Hint>Older versions are removed once you have more than this many.</Hint>
        </div>
      </div>

      {shownError && (
        <Alert tone="error" role="alert">
          {shownError}
        </Alert>
      )}

      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? 'Saving…' : mode === 'add' ? 'Add folder' : 'Save changes'}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** "Every day at HH:MM" or "Every N hours", as two radio choices with their own field. */
export function ScheduleField({
  draft,
  onChange,
}: {
  draft: ScheduleDraft;
  onChange: (next: ScheduleDraft) => void;
}) {
  const options: Array<{ id: ScheduleDraft['kind']; label: string }> = [
    { id: 'daily', label: 'Every day at' },
    { id: 'every', label: 'Every' },
  ];
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-[0.98rem] font-semibold">When to back up</legend>
      <div role="radiogroup" aria-label="When to back up" className="grid gap-2 sm:grid-cols-2">
        {options.map((option) => {
          const selected = draft.kind === option.id;
          return (
            <label
              key={option.id}
              className={cx(
                'flex cursor-pointer items-center gap-3 rounded-[10px] border px-3.5 py-2.5',
                selected ? 'border-accent bg-accent-soft' : 'border-line bg-panel'
              )}
            >
              <input
                type="radio"
                name="own-schedule-kind"
                value={option.id}
                checked={selected}
                onChange={() => onChange({ ...draft, kind: option.id })}
                className="size-4"
              />
              <span className="flex flex-wrap items-center gap-2">
                {option.label}
                {option.id === 'daily' ? (
                  <TextInput
                    aria-label="Time of day"
                    className="w-24 font-mono"
                    inputMode="numeric"
                    placeholder="03:00"
                    disabled={!selected}
                    value={draft.time}
                    onChange={(event) => onChange({ ...draft, time: event.target.value })}
                  />
                ) : (
                  <span className="flex items-center gap-2">
                    <TextInput
                      aria-label="Hours between backups"
                      className="w-20"
                      inputMode="numeric"
                      disabled={!selected}
                      value={draft.hours}
                      onChange={(event) => onChange({ ...draft, hours: event.target.value })}
                    />
                    hours
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
