import { useState } from 'react';
import { Alert, Button, CardTitle, Hint, Label, TextInput, cx } from '../primitives';
import { errorMessage } from '../../lib/api';
import { copyText } from '../../lib/copy';
import { ownApi } from '../../lib/own';
import { saveTextAsFile } from '../../lib/save-file';
import {
  checkPassphrase,
  matchesLastFour,
  maskKey,
  nextStep,
  previousStep,
  stepsFor,
  startStep,
  type KeyRoute,
  type KeyWizardStep,
} from '../../lib/key-wizard';

type ChosenRoute = Exclude<KeyRoute, 'resume'>;

const ROUTE_OPTIONS: Array<{ id: ChosenRoute; label: string; hint: string; recommended?: boolean }> = [
  {
    id: 'file',
    label: 'Save an encrypted key file',
    hint: 'A file locked with a passphrase you choose. Keep it on a USB stick or somewhere safe off this computer.',
    recommended: true,
  },
  {
    id: 'copy',
    label: 'Copy the key to your password manager',
    hint: 'Store the key as a Secure Note named “LazyBackup key” in the password manager you already use.',
  },
  {
    id: 'both',
    label: 'Do both',
    hint: 'A key file and a copy in your password manager. Two copies, so losing one isn’t the end.',
  },
];

const MISMATCH = 'Those don’t match the end of your key. Check the last four characters and try again.';

/**
 * The backup-key wizard: explain, choose how to keep it, save it, then prove it
 * was saved by typing the key's last four characters. Blocking before the first
 * backup; also shown from Settings. The revealed key lives only in this component.
 */
export function KeyWizard({
  resume = false,
  onDone,
  onClose,
}: {
  /** A key already exists here but was never confirmed: start at the check. */
  resume?: boolean;
  onDone: () => void;
  /** Settings passes this to offer "Not now". The first-backup flow does not. */
  onClose?: () => void;
}) {
  const [route, setRoute] = useState<KeyRoute>(resume ? 'resume' : 'file');
  const [step, setStep] = useState<KeyWizardStep>(resume ? startStep('resume') : 'intro');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [repeat, setRepeat] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [typed, setTyped] = useState('');

  const steps = stepsFor(route);
  const position = steps.indexOf(step);
  const forward = () => {
    setError('');
    setNotice('');
    setStep(nextStep(route, step));
  };
  const back = () => {
    setError('');
    setNotice('');
    setStep(previousStep(route, step));
  };

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const saveKeyFile = () =>
    run(async () => {
      const verdict = checkPassphrase(passphrase, repeat);
      if (!verdict.ok) throw new Error(verdict.hint);
      const exported = await ownApi.exportKey(passphrase);
      const saved = await saveTextAsFile(exported.filename, exported.content);
      if (saved.kind === 'cancelled') {
        setNotice('Not saved yet. Choose “Save key file” again when you’re ready.');
        return;
      }
      setPassphrase('');
      setRepeat('');
      forward();
      setNotice(
        saved.kind === 'saved'
          ? `Saved to ${saved.where}.`
          : 'The file was downloaded. Move it somewhere safe, away from this computer if you can.'
      );
    });

  const reveal = () =>
    run(async () => {
      const { secretKey } = await ownApi.revealKey();
      setSecret(secretKey);
    });

  const copy = async () => {
    if (!secret) return;
    const ok = await copyText(secret);
    setNotice(ok ? 'Copied. Paste it into your password manager now.' : 'Select the key above and copy it by hand.');
  };

  const confirm = () =>
    run(async () => {
      if (!secret) throw new Error('Show your key first, then type its last four characters.');
      if (!matchesLastFour(secret, typed)) throw new Error(MISMATCH);
      try {
        await ownApi.confirmKey(typed.trim());
      } catch (err) {
        // The agent compares the same four characters; its answer wins if they differ.
        throw new Error(errorMessage(err) || MISMATCH);
      }
      setSecret(null);
      setTyped('');
      setStep('done');
    });

  return (
    <section aria-labelledby="key-wizard-title" className="grid gap-4 rounded-2xl border border-accent bg-panel p-5 shadow-card md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle id="key-wizard-title">Your backup key</CardTitle>
        {step !== 'done' && (
          <Hint className="text-xs">
            Step {position + 1} of {steps.length - 1}
          </Hint>
        )}
      </div>

      {step === 'intro' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Save your backup key first</h3>
          <p className="text-[0.95rem]">
            Your folders are locked with this key before they leave this computer. It is the only thing that opens
            them again.
          </p>
          <Alert tone="warn">
            Without this key nobody — not even you — can open your backups. If this computer dies, you need it.
          </Alert>
          <p className="text-[0.95rem]">It takes about a minute. You’ll save it in one or two places, then confirm.</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={forward}>Continue</Button>
            {onClose && (
              <Button variant="secondary" onClick={onClose}>
                Not now
              </Button>
            )}
          </div>
        </div>
      )}

      {step === 'route' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">How do you want to keep it?</h3>
          <Hint>You can add the other kind of copy later from Settings.</Hint>
          <div role="radiogroup" aria-label="How to save the key" className="grid gap-2">
            {ROUTE_OPTIONS.map((option) => {
              const selected = route === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => setRoute(option.id)}
                  className={cx(
                    'grid cursor-pointer gap-1 rounded-[10px] border px-3.5 py-3 text-left transition-colors',
                    selected ? 'border-accent bg-accent-soft' : 'border-line bg-panel-soft hover:border-line-strong'
                  )}
                >
                  <span className="font-semibold">
                    {option.label}
                    {option.recommended && <span className="ml-2 text-xs font-semibold text-accent">Recommended</span>}
                  </span>
                  <span className="text-sm text-muted">{option.hint}</span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={back}>
              Back
            </Button>
            <Button onClick={forward}>Continue</Button>
          </div>
        </div>
      )}

      {step === 'file' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Choose a passphrase for the key file</h3>
          <Hint>
            You’ll type this passphrase whenever you use the file. It can’t be recovered if you forget it, so write it
            down somewhere safe.
          </Hint>
          <div className="grid gap-1.5">
            <Label htmlFor="key-passphrase">Passphrase</Label>
            <TextInput
              id="key-passphrase"
              type="password"
              autoComplete="new-password"
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="key-passphrase-repeat">Type it again</Label>
            <TextInput
              id="key-passphrase-repeat"
              type="password"
              autoComplete="new-password"
              value={repeat}
              onChange={(event) => setRepeat(event.target.value)}
            />
          </div>
          <PassphraseHint passphrase={passphrase} repeat={repeat} />
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={back}>
              Back
            </Button>
            <Button disabled={busy} onClick={saveKeyFile}>
              {busy ? 'Saving…' : 'Save key file'}
            </Button>
          </div>
        </div>
      )}

      {step === 'copy' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Copy the key to your password manager</h3>
          <Hint>Shown only when you ask for it. Store it as a Secure Note named “LazyBackup key”, then come back here.</Hint>
          {secret === null ? (
            <RevealButton busy={busy} onReveal={reveal} />
          ) : (
            <>
              <pre className="overflow-x-auto rounded-[10px] border border-line bg-panel-soft p-3 font-mono text-[0.84rem] break-all whitespace-pre-wrap select-all">
                {secret}
              </pre>
              <div>
                <Button variant="secondary" onClick={copy}>
                  Copy key
                </Button>
              </div>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={back}>
              Back
            </Button>
            <Button disabled={busy || secret === null} onClick={forward}>
              I’ve saved it
            </Button>
          </div>
        </div>
      )}

      {step === 'confirm' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Confirm the key is saved</h3>
          {secret === null ? (
            <>
              <Hint>To check, show your key and type back its last four characters.</Hint>
              <RevealButton busy={busy} onReveal={reveal} />
            </>
          ) : (
            <>
              <Hint>Your key, with everything hidden except its last four characters:</Hint>
              <p
                aria-label="Your key, partly hidden"
                className="rounded-[10px] border border-line bg-panel-soft px-3.5 py-2.5 font-mono text-[0.98rem] break-all"
              >
                {maskKey(secret)}
              </p>
              <div className="grid gap-1.5">
                <Label htmlFor="key-last4">Type the last four characters</Label>
                <TextInput
                  id="key-last4"
                  className="max-w-40 font-mono tracking-widest uppercase"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={8}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                />
              </div>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {position > 0 && (
              <Button variant="secondary" disabled={busy} onClick={back}>
                Back
              </Button>
            )}
            {secret !== null && (
              <Button disabled={busy || typed.trim() === ''} onClick={confirm}>
                {busy ? 'Checking…' : 'Confirm'}
              </Button>
            )}
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Your backup key is saved</h3>
          <p className="text-[0.95rem]">
            You can back up your folders now. You can export or import the key later from Settings.
          </p>
          <div>
            <Button onClick={onDone}>Done</Button>
          </div>
        </div>
      )}

      {error && (
        <Alert tone="error" role="alert">
          {error}
        </Alert>
      )}
      {notice && (
        <p role="status" aria-live="polite" className="text-sm text-muted">
          {notice}
        </p>
      )}
    </section>
  );
}

/** The reveal needs an explicit "nobody is watching" tick, then the button. */
export function RevealButton({ busy, onReveal }: { busy: boolean; onReveal: () => void }) {
  const [agreed, setAgreed] = useState(false);
  return (
    <div className="grid gap-3">
      <label className="flex items-start gap-2.5 text-sm">
        <input
          type="checkbox"
          className="mt-1 size-4"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>Nobody else can see my screen right now.</span>
      </label>
      <div>
        <Button variant="secondary" disabled={busy || !agreed} onClick={onReveal}>
          {busy ? 'Showing…' : 'Show my key'}
        </Button>
      </div>
    </div>
  );
}

function PassphraseHint({ passphrase, repeat }: { passphrase: string; repeat: string }) {
  if (passphrase === '' && repeat === '') return <Hint>At least 12 characters.</Hint>;
  const verdict = checkPassphrase(passphrase, repeat);
  return (
    <p role="status" aria-live="polite" className={cx('text-sm', verdict.ok ? 'text-ok' : 'text-muted')}>
      {verdict.hint}
    </p>
  );
}
