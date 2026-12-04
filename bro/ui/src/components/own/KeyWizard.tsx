import { useState } from 'react';
import { Alert, Button, CardTitle, Hint, Label, TextArea, TextInput, cx } from '../primitives';
import { errorMessage } from '../../lib/api';
import { copyText } from '../../lib/copy';
import { isDesktopApp, openTextFile } from '../../lib/desktop';
import { readKeyFileText } from '../../lib/open-file';
import { ownApi } from '../../lib/own';
import { saveTextAsFile } from '../../lib/save-file';
import {
  checkPassphrase,
  looksLikeKey,
  nextStep,
  normaliseKeyText,
  previousStep,
  proofFor,
  stepsFor,
  startStep,
  type KeyRoute,
  type KeyWizardStep,
} from '../../lib/key-wizard';

const ROUTE_OPTIONS: Array<{ id: KeyRoute; label: string; hint: string; recommended?: boolean }> = [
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

const NOT_A_KEY = 'That doesn’t look like a backup key. Paste the whole key from your password manager.';

/**
 * The backup-key wizard: explain, choose how to keep it, save it, then prove it
 * was saved: re-open the key file and type its passphrase, or paste the whole key
 * back from the password manager. Blocking before the first backup; also shown
 * from Settings. The revealed key lives only in this component, and only until
 * the user moves past the copy step.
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
  const [route, setRoute] = useState<KeyRoute>('file');
  const [step, setStep] = useState<KeyWizardStep>(startStep(resume));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [repeat, setRepeat] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [keyFile, setKeyFile] = useState<{ text: string; name: string } | null>(null);
  const [filePassphrase, setFilePassphrase] = useState('');
  const [pasted, setPasted] = useState('');

  const steps = stepsFor(route);
  const position = steps.indexOf(step);
  const proof = proofFor(route);

  // Leaving the copy step hides the revealed key: the check must not read it off the screen.
  const leaveStep = () => {
    setError('');
    setNotice('');
    if (step === 'copy') setSecret(null);
  };
  const forward = () => {
    leaveStep();
    setStep(nextStep(route, step));
  };
  const back = () => {
    leaveStep();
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

  /** Desktop: the native open dialog, filtered to key files. Cancelling changes nothing. */
  const chooseDesktopKeyFile = () =>
    run(async () => {
      const text = await openTextFile();
      if (text !== null) setKeyFile({ text, name: '' });
    });

  /** Browser: the file input's choice, read as text. */
  const chooseBrowserKeyFile = (file: File | undefined) =>
    run(async () => {
      if (!file) return;
      setKeyFile({ text: await readKeyFileText(file), name: file.name });
    });

  const checkKeyFile = () =>
    run(async () => {
      if (!keyFile) throw new Error('Choose the key file you saved.');
      if (filePassphrase === '') throw new Error('Enter the passphrase you chose for the key file.');
      await ownApi.verifyKeyFile(keyFile.text, filePassphrase);
      setKeyFile(null);
      setFilePassphrase('');
      setStep('done');
    });

  const checkPasted = () =>
    run(async () => {
      if (!looksLikeKey(pasted)) throw new Error(NOT_A_KEY);
      await ownApi.verifyKeySecret(normaliseKeyText(pasted));
      setPasted('');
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
          <h3 className="text-xl font-semibold tracking-tight">Set up your backup key first</h3>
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
          <Hint>
            Shown only when you ask for it. Store it as a Secure Note named “LazyBackup key”, then come back here. You
            will paste it back to check it.
          </Hint>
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

      {step === 'confirm' && proof === 'file' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Check your key file</h3>
          <Hint>Open the key file you just saved and enter its passphrase. This proves you can get your key back.</Hint>
          {isDesktopApp() ? (
            <div>
              <Button variant="secondary" disabled={busy} onClick={chooseDesktopKeyFile}>
                Choose the key file
              </Button>
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor="key-file">Key file</Label>
              <input
                id="key-file"
                type="file"
                accept=".age,.txt,text/plain"
                disabled={busy}
                className="text-sm"
                onChange={(event) => void chooseBrowserKeyFile(event.target.files?.[0])}
              />
            </div>
          )}
          {keyFile && (
            <p role="status" className="text-sm text-muted">
              {keyFile.name ? `Chosen: ${keyFile.name}.` : 'Key file chosen.'}
            </p>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor="key-file-passphrase">Passphrase for the key file</Label>
            <TextInput
              id="key-file-passphrase"
              type="password"
              autoComplete="off"
              value={filePassphrase}
              onChange={(event) => setFilePassphrase(event.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={back}>
              Back
            </Button>
            <Button disabled={busy || !keyFile || filePassphrase === ''} onClick={checkKeyFile}>
              {busy ? 'Checking…' : 'Check the key file'}
            </Button>
          </div>
        </div>
      )}

      {step === 'confirm' && proof === 'secret' && (
        <div className="grid gap-3">
          <h3 className="text-xl font-semibold tracking-tight">Paste your key from your password manager</h3>
          <Hint>
            Open the Secure Note named “LazyBackup key”, copy the whole key, and paste it here. The key isn’t shown on
            this screen, so pasting it back proves it’s saved.
          </Hint>
          <div className="grid gap-1.5">
            <Label htmlFor="key-paste">Your key</Label>
            <TextArea
              id="key-paste"
              rows={3}
              spellCheck={false}
              autoComplete="off"
              value={pasted}
              onChange={(event) => setPasted(event.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={back}>
              Back
            </Button>
            <Button disabled={busy || pasted.trim() === ''} onClick={checkPasted}>
              {busy ? 'Checking…' : 'Check the key'}
            </Button>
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
