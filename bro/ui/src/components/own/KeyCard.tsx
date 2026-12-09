import { useState } from 'react';
import { Alert, Button, Card, CardTitle, Hint, Label, TextArea, TextInput } from '../primitives';
import { errorMessage } from '../../lib/api';
import { copyText } from '../../lib/copy';
import { checkPassphrase } from '../../lib/key-wizard';
import { keyNeedsSetup, ownApi, recoverySummary, type KeyImportResult, type OwnKey } from '../../lib/own';
import { saveTextAsFile } from '../../lib/save-file';
import { useOwnState } from '../../lib/own-state';
import { formatDate } from '../../lib/format';
import { KeyWizard, RevealButton } from './KeyWizard';
import { RecoverButton } from './RecoverButton';

type Panel = 'export' | 'show' | 'import' | null;

/** Settings → "Your backup key": set up, export again, show, or import. */
export function KeyCard() {
  const { state, error, reload } = useOwnState();
  const [wizard, setWizard] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  const [notice, setNotice] = useState('');

  const key: OwnKey | undefined = state?.key;
  const needsSetup = key ? keyNeedsSetup(key) : false;
  // Only a key that was saved (or already used for backups) is replaced by an import; a key
  // made by Show or Export on a fresh install is not in use yet.
  const keyInUse = key?.exists === true && Boolean(key.confirmedAt);
  const host = state?.host?.name?.trim() || 'your friend';

  if (!state) {
    return (
      <Card labelledBy="key-card-title">
        <CardTitle id="key-card-title">Your backup key</CardTitle>
        {error ? (
          <Alert tone="error" role="alert" className="mt-3">
            {error}
          </Alert>
        ) : (
          <Hint className="mt-3">Loading…</Hint>
        )}
      </Card>
    );
  }

  if (wizard || (needsSetup && key?.exists)) {
    return (
      <KeyWizard
        onClose={wizard ? () => setWizard(false) : undefined}
        onDone={() => {
          setWizard(false);
          setNotice('Your backup key is saved.');
          void reload();
        }}
      />
    );
  }

  return (
    <Card labelledBy="key-card-title" className="grid gap-4">
      <CardTitle id="key-card-title">Your backup key</CardTitle>

      {needsSetup ? (
        <>
          <Alert tone="warn">
            Set up your backup key before the first backup. Until you do, your folders can’t be backed up. Already have
            a key from another computer? Import it instead.
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setWizard(true)}>Set up my backup key</Button>
            <Button variant="secondary" onClick={() => setPanel(panel === 'import' ? null : 'import')}>
              Import a key
            </Button>
          </div>
        </>
      ) : (
        <>
          <Hint>
            Saved{key?.confirmedAt ? ` on ${formatDate(key.confirmedAt)}` : ''}. Without this key nobody can open your
            backups, so keep a copy somewhere safe.
          </Hint>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => setPanel(panel === 'export' ? null : 'export')}>
              Export key file
            </Button>
            <Button variant="secondary" onClick={() => setPanel(panel === 'show' ? null : 'show')}>
              Show key
            </Button>
            <Button variant="secondary" onClick={() => setPanel(panel === 'import' ? null : 'import')}>
              Import a key
            </Button>
          </div>
          <div className="grid gap-2 border-t border-line pt-4">
            <Hint>
              Reinstalled LazyBro or moved to a new computer? Your backups are still on {host}. This key can find them.
            </Hint>
            <RecoverButton
              host={host}
              onResult={(message) => {
                setNotice(message);
                void reload();
              }}
            />
          </div>
        </>
      )}

      {panel === 'export' && (
        <ExportForm
          onSaved={(where) => {
            setPanel(null);
            setNotice(where);
          }}
        />
      )}
      {panel === 'show' && <ShowKey onClose={() => setPanel(null)} />}
      {panel === 'import' && (
        <ImportForm
          keyInUse={keyInUse}
          onImported={(result) => {
            setPanel(null);
            const summary = recoverySummary(result.recovered, host);
            setNotice(summary ? `Key imported. ${summary}` : 'Key imported.');
            void reload();
          }}
        />
      )}

      {notice && (
        <p role="status" aria-live="polite" className="text-sm text-muted">
          {notice}
        </p>
      )}
    </Card>
  );
}

function ExportForm({ onSaved }: { onSaved: (where: string) => void }) {
  const [passphrase, setPassphrase] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const verdict = checkPassphrase(passphrase, repeat);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const exported = await ownApi.exportKey(passphrase);
      const saved = await saveTextAsFile(exported.filename, exported.content);
      if (saved.kind === 'cancelled') return;
      onSaved(saved.kind === 'saved' ? `Saved to ${saved.where}.` : 'The key file was downloaded.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-3 border-t border-line pt-4">
      <Hint>Choose a passphrase for this copy of the key file. It doesn’t have to match the one you used before.</Hint>
      <PassphraseFields passphrase={passphrase} repeat={repeat} onPassphrase={setPassphrase} onRepeat={setRepeat} />
      <p role="status" aria-live="polite" className={`text-sm ${verdict.ok ? 'text-ok' : 'text-muted'}`}>
        {passphrase || repeat ? verdict.hint : 'At least 12 characters.'}
      </p>
      <div>
        <Button disabled={busy || !verdict.ok} onClick={save}>
          {busy ? 'Saving…' : 'Save key file'}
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

function ShowKey({ onClose }: { onClose: () => void }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');

  const reveal = async () => {
    setBusy(true);
    setError('');
    try {
      const { secretKey } = await ownApi.revealKey();
      setSecret(secretKey);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!secret) return;
    setCopied((await copyText(secret)) ? 'Copied.' : 'Select the key above and copy it by hand.');
  };

  return (
    <div className="grid gap-3 border-t border-line pt-4">
      {secret === null ? (
        <RevealButton busy={busy} onReveal={reveal} />
      ) : (
        <>
          <Hint>Anyone with this key can open your backups. Store it only in a password manager or somewhere safe.</Hint>
          <pre className="overflow-x-auto rounded-[10px] border border-line bg-panel-soft p-3 font-mono text-[0.84rem] break-all whitespace-pre-wrap select-all">
            {secret}
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={copy}>
              Copy key
            </Button>
            <Button variant="link" onClick={() => setSecret(null)}>
              Hide key
            </Button>
            {copied && (
              <span role="status" className="text-sm text-muted">
                {copied}
              </span>
            )}
          </div>
        </>
      )}
      <div>
        <Button variant="link" onClick={onClose}>
          Close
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

function ImportForm({
  keyInUse,
  onImported,
}: {
  /** A key is saved here and backups may use it: importing another one needs the replace tick. */
  keyInUse: boolean;
  onImported: (result: KeyImportResult) => void;
}) {
  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [content, setContent] = useState('');
  const [fileName, setFileName] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const readFile = async (file: File | undefined) => {
    setError('');
    if (!file) return;
    setFileName(file.name);
    setContent(await file.text());
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (mode === 'file' && !content) throw new Error('Choose the key file first.');
      if (mode === 'paste' && !content.trim()) throw new Error('Paste your key first.');
      if (mode === 'file' && passphrase.trim() === '') throw new Error('Type the passphrase for the key file.');
      const replaceNow = keyInUse && replace;
      const body =
        mode === 'file'
          ? { content, passphrase, replace: replaceNow }
          : { secretKey: content.trim(), replace: replaceNow };
      const result = await ownApi.importKey(body);
      setContent('');
      setPassphrase('');
      onImported(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-4 border-t border-line pt-4">
      {keyInUse && (
        <Alert tone="warn">
          You already have a backup key here. Importing another one replaces it for new backups. Your current key is
          kept so older backups still open. Only import a key you saved yourself.
        </Alert>
      )}
      <div role="radiogroup" aria-label="Import from" className="flex flex-wrap gap-2">
        {(
          [
            ['file', 'Key file'],
            ['paste', 'Pasted key'],
          ] as const
        ).map(([id, label]) => (
          <Button
            key={id}
            variant={mode === id ? 'primary' : 'secondary'}
            role="radio"
            aria-checked={mode === id}
            onClick={() => {
              setMode(id);
              setContent('');
              setError('');
            }}
          >
            {label}
          </Button>
        ))}
      </div>

      {mode === 'file' ? (
        <div className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="import-file">Key file</Label>
            <input
              id="import-file"
              type="file"
              accept=".age,text/plain"
              className="text-sm"
              onChange={(event) => void readFile(event.target.files?.[0])}
            />
            {fileName && <Hint>Chosen: {fileName}</Hint>}
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="import-passphrase">Passphrase for that file</Label>
            <TextInput
              id="import-passphrase"
              type="password"
              autoComplete="off"
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
            />
          </div>
        </div>
      ) : (
        <div className="grid gap-1.5">
          <Label htmlFor="import-paste">Your key</Label>
          <TextArea
            id="import-paste"
            spellCheck={false}
            autoComplete="off"
            placeholder="Paste the key from your password manager"
            value={content}
            onChange={(event) => setContent(event.target.value)}
          />
        </div>
      )}

      {keyInUse && (
        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="checkbox"
            className="mt-1 size-4"
            checked={replace}
            onChange={(event) => setReplace(event.target.checked)}
          />
          <span>Replace my current backup key with this one.</span>
        </label>
      )}

      <div>
        <Button disabled={busy || (keyInUse && !replace)} onClick={submit}>
          {busy ? 'Importing…' : 'Import key'}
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

function PassphraseFields({
  passphrase,
  repeat,
  onPassphrase,
  onRepeat,
}: {
  passphrase: string;
  repeat: string;
  onPassphrase: (value: string) => void;
  onRepeat: (value: string) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="grid gap-1.5">
        <Label htmlFor="export-passphrase">Passphrase</Label>
        <TextInput
          id="export-passphrase"
          type="password"
          autoComplete="new-password"
          value={passphrase}
          onChange={(event) => onPassphrase(event.target.value)}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="export-passphrase-repeat">Type it again</Label>
        <TextInput
          id="export-passphrase-repeat"
          type="password"
          autoComplete="new-password"
          value={repeat}
          onChange={(event) => onRepeat(event.target.value)}
        />
      </div>
    </div>
  );
}
