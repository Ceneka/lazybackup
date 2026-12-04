import { useEffect, useRef, useState } from 'react';
import { FolderPicker } from '../components/FolderPicker';
import { Alert, Button, Card, cx, Hint, SelectInput, Switch } from '../components/primitives';
import { api, errorMessage } from '../lib/api';
import { useLive } from '../lib/live';
import { isPresetSpeed, SPEED_PRESETS, speedLabel } from '../lib/speed';
import { autostartHint, displayName } from '../lib/status';

const STEPS = 4;

/**
 * Guided setup after connecting: folder, start at login, speed. One question
 * per screen. Skip finishes without changing the speed.
 */
export function Onboarding() {
  const { status, refresh } = useLive();
  const config = status?.config;
  const name = displayName(config ?? { remoteLabel: null });
  const currentDir = config?.shareDir ?? '';
  const currentKbps = Number(config?.maxTransferKBps) || 0;
  const [step, setStep] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [folder, setFolder] = useState(currentDir);
  const [speed, setSpeed] = useState(String(currentKbps));
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  // Each step starts at its heading, for screen readers and keyboard users.
  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  const autostart = status?.autostart;

  const go = (next: number) => {
    setError('');
    setStep(Math.min(STEPS, Math.max(1, next)));
  };

  const saveFolder = async (): Promise<boolean> => {
    const value = folder.trim();
    if (!value || value === currentDir) return true;
    try {
      await api('/api/config', { method: 'POST', body: { shareDir: value } });
      await refresh();
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    }
  };

  const toggleAutostart = async (enabled: boolean) => {
    setError('');
    setBusy(true);
    try {
      await api('/api/autostart', { method: 'POST', body: { enabled } });
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const finish = async (saveSpeed: boolean) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (saveSpeed) {
        const kbps = Number(speed);
        if (Number.isFinite(kbps)) {
          await api('/api/config', { method: 'POST', body: { maxTransferKBps: kbps } });
        }
      }
      // Marks the autostart question as answered, so nothing asks again.
      await api('/api/autostart', { method: 'POST', body: { prompted: true } });
      await api('/api/config', { method: 'POST', body: { onboardingDone: true } });
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const next = async () => {
    if (busy) return;
    if (step === 2) {
      setBusy(true);
      const saved = await saveFolder();
      setBusy(false);
      if (saved) go(3);
      return;
    }
    if (step < STEPS) {
      go(step + 1);
      return;
    }
    await finish(true);
  };

  const titles: Record<number, string> = {
    1: `Connected to ${name}`,
    2: 'Choose the folder',
    3: 'Start LazyBro when I log in',
    4: 'Limit the speed (optional)',
  };

  // A custom limit set earlier stays selectable as "current" rather than
  // silently turning into Unlimited.
  const speedOptions = [
    ...SPEED_PRESETS.map((preset) => ({ value: String(preset.kbps), label: preset.label })),
    ...(currentKbps > 0 && !isPresetSpeed(currentKbps)
      ? [{ value: String(currentKbps), label: `${speedLabel(currentKbps)} (current)` }]
      : []),
  ];

  return (
    <Card labelledBy="onboarding-title" className="p-6 md:p-7">
      <div className="flex items-center justify-between gap-3">
        <p aria-live="polite" className="text-xs font-semibold tracking-wider text-muted uppercase">
          Step {step} of {STEPS}
        </p>
        <ol aria-hidden="true" className="flex gap-1.5">
          {Array.from({ length: STEPS }, (_, index) => (
            <li key={index} className={cx('size-2.5 rounded-full', index < step ? 'bg-accent' : 'bg-line-strong')} />
          ))}
        </ol>
      </div>

      <div className="mt-5 grid gap-4">
        <h2
          id="onboarding-title"
          ref={headingRef}
          tabIndex={-1}
          className="text-2xl leading-tight font-semibold tracking-tight focus:outline-none"
        >
          {titles[step]}
        </h2>

        {step === 1 && (
          <p>
            LazyBro lends a folder on this computer for your friend’s encrypted backups, and you can’t open what’s
            stored there. Keep this computer on and LazyBro running so backups keep arriving.
          </p>
        )}

        {step === 2 && (
          <>
            <p>
              Pick a folder with enough free space. It’s only for your friend’s backups, so don’t put your own files in
              it. They aren’t backed up.
            </p>
            <Hint>Current folder: {currentDir || '…'}</Hint>
            <FolderPicker id="onb-folder" value={folder} onChange={setFolder} onError={setError} />
          </>
        )}

        {step === 3 && (
          <>
            <p>
              Recommended. LazyBro then starts on its own after a restart, so your friend’s backups keep arriving without
              you opening it.
            </p>
            <div className="flex items-start gap-3">
              {autostart?.supported === true && (
                <Switch
                  checked={autostart.enabled === true}
                  disabled={busy}
                  onChange={toggleAutostart}
                  labelledBy="onb-autostart-label"
                />
              )}
              <div className="grid gap-0.5">
                <p id="onb-autostart-label" className="text-[0.95rem] font-semibold">
                  Start LazyBro when I log in
                </p>
                <Hint>{autostartHint(autostart)}</Hint>
              </div>
            </div>
          </>
        )}

        {step === 4 && (
          <>
            <p>Limit how much of your internet LazyBro uses while backups move. You can change this later in Settings.</p>
            <div className="grid gap-1.5">
              <label htmlFor="onb-speed" className="text-[0.98rem] font-semibold">
                Speed
              </label>
              <SelectInput id="onb-speed" value={speed} onChange={(event) => setSpeed(event.target.value)}>
                {speedOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </SelectInput>
            </div>
          </>
        )}

        {error && (
          <Alert tone="error" role="alert">
            {error}
          </Alert>
        )}

        <div className="mt-2 flex flex-wrap items-center gap-3">
          {step > 1 && (
            <Button variant="secondary" disabled={busy} onClick={() => go(step - 1)}>
              Back
            </Button>
          )}
          <Button variant="link" disabled={busy} onClick={() => finish(false)}>
            Skip
          </Button>
          <Button className="ml-auto" disabled={busy} onClick={next}>
            {step === STEPS ? 'You’re all set' : 'Next'}
          </Button>
        </div>
      </div>
    </Card>
  );
}
