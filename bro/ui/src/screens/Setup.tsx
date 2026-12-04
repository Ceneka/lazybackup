import { useState } from 'react';
import { AboutCard } from '../components/AboutCard';
import { Alert, Button, Card, CardTitle, Hint, Label, TextArea, TextInput } from '../components/primitives';
import { api, errorMessage } from '../lib/api';
import { useLive } from '../lib/live';
import type { BroStatus } from '../lib/types';

const NAME_REQUIRED = "Add your name first, so your friend knows it's you.";
const INVITE_REQUIRED = 'Paste the invite your friend sent you — it starts with lb1.';

/** First run, not connected yet: name and invite. The folder comes after connecting. */
export function SetupScreen({
  notice,
  onConnected,
  onStopped,
}: {
  notice: string;
  onConnected: () => void;
  onStopped: () => void;
}) {
  const { status, refresh } = useLive();
  const [name, setName] = useState(() => savedName(status));
  const [invite, setInvite] = useState('');
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);

  const connect = async () => {
    setError('');
    const label = name.trim();
    const code = invite.trim();
    if (!label) {
      setError(NAME_REQUIRED);
      document.getElementById('setup-name')?.focus();
      return;
    }
    if (!code) {
      setError(INVITE_REQUIRED);
      document.getElementById('setup-invite')?.focus();
      return;
    }
    setConnecting(true);
    try {
      await api('/api/pair', { method: 'POST', body: { inviteCode: code, label } });
      setInvite('');
      onConnected();
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <div className="grid gap-5">
      <header className="text-center">
        <p className="text-sm font-semibold tracking-wider text-muted uppercase">LazyBro</p>
        <h1 className="mt-1 text-3xl leading-tight font-semibold tracking-tight">Welcome</h1>
        <p className="mx-auto mt-2 max-w-md text-[0.98rem] text-muted">
          Lend a folder to a friend who runs LazyBackup. Set up in 3 steps.
        </p>
      </header>

      {notice && <Alert tone="ok">{notice}</Alert>}

      <Card labelledBy="setup-title">
        <CardTitle id="setup-title">Set up in 3 steps</CardTitle>
        <ol className="mt-4 grid list-none gap-5 p-0">
          <li className="grid gap-2">
            <div className="flex items-center gap-2.5">
              <StepNumber n={1} />
              <Label htmlFor="setup-name">Your name</Label>
            </div>
            <TextInput
              id="setup-name"
              placeholder="e.g. Alex"
              maxLength={80}
              autoComplete="given-name"
              aria-describedby="setup-name-hint"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <Hint id="setup-name-hint">So your friend knows it’s you.</Hint>
          </li>

          <li className="grid gap-2">
            <div className="flex items-center gap-2.5">
              <StepNumber n={2} />
              <Label htmlFor="setup-invite">Paste the invite your friend sent you</Label>
            </div>
            <TextArea
              id="setup-invite"
              placeholder="lb1.…"
              rows={4}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              aria-describedby="setup-invite-hint"
              value={invite}
              onChange={(event) => setInvite(event.target.value)}
            />
            <Hint id="setup-invite-hint">It starts with lb1. Pasting the whole message is fine.</Hint>
            <div>
              <Button disabled={connecting} onClick={connect}>
                {connecting ? 'Connecting…' : 'Connect'}
              </Button>
            </div>
            {error && (
              <Alert tone="error" role="alert">
                {error}
              </Alert>
            )}
          </li>

          <li className="grid gap-2 opacity-60">
            <div className="flex items-center gap-2.5">
              <StepNumber n={3} />
              <span className="text-[0.98rem] font-semibold">Choose a folder</span>
            </div>
            <Hint>You’ll pick the folder to share right after you connect.</Hint>
          </li>
        </ol>
        <p className="mt-6 border-t border-line pt-4 text-sm leading-relaxed text-muted">
          Your friend uses LazyBackup. You’re lending them a folder on this computer; their files stay encrypted and
          you can’t open them.
        </p>
      </Card>

      <div className="grid justify-items-center gap-3">
        <Button variant="link" aria-expanded={aboutOpen} onClick={() => setAboutOpen((open) => !open)}>
          About LazyBro &amp; quit
        </Button>
        {aboutOpen && (
          <div className="w-full">
            <AboutCard onStopped={onStopped} />
          </div>
        )}
      </div>
    </div>
  );
}

export function StepNumber({ n }: { n: number }) {
  return (
    <span
      aria-hidden="true"
      className="grid size-7 shrink-0 place-items-center rounded-full bg-accent-soft text-sm font-bold text-accent"
    >
      {n}
    </span>
  );
}

function savedName(status: BroStatus | null): string {
  const saved = (status?.config.label || '').trim();
  return saved && saved !== 'LazyBro' ? saved : '';
}
