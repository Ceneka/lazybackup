// The backup-key wizard as data: which steps a route goes through, passphrase
// checks, and the last-four check. Pure, so the flow can be tested without a
// page. The component owns the form values and the API calls.

export type KeyRoute = 'file' | 'copy' | 'both' | 'resume';

export type KeyWizardStep = 'intro' | 'route' | 'file' | 'copy' | 'confirm' | 'done';

const SEQUENCES: Record<KeyRoute, KeyWizardStep[]> = {
  file: ['intro', 'route', 'file', 'confirm', 'done'],
  copy: ['intro', 'route', 'copy', 'confirm', 'done'],
  both: ['intro', 'route', 'file', 'copy', 'confirm', 'done'],
  // A key already exists on this computer but was never confirmed.
  resume: ['confirm', 'done'],
};

export function stepsFor(route: KeyRoute): KeyWizardStep[] {
  return SEQUENCES[route];
}

/** The step after `step` on this route, or `step` itself at the end. */
export function nextStep(route: KeyRoute, step: KeyWizardStep): KeyWizardStep {
  const steps = SEQUENCES[route];
  const index = steps.indexOf(step);
  if (index < 0) return steps[0];
  return steps[Math.min(steps.length - 1, index + 1)];
}

export function previousStep(route: KeyRoute, step: KeyWizardStep): KeyWizardStep {
  const steps = SEQUENCES[route];
  const index = steps.indexOf(step);
  if (index <= 0) return steps[0];
  return steps[index - 1];
}

/** Where the wizard starts: at the top, or at the confirmation when a key exists already. */
export function startStep(route: KeyRoute): KeyWizardStep {
  return SEQUENCES[route][0];
}

export const PASSPHRASE_MIN = 12;

export type PassphraseCheck =
  | { ok: true; strength: 'good' | 'strong'; hint: string }
  | { ok: false; hint: string };

/** Length rules and a plain-language hint. The agent enforces the same minimum. */
export function checkPassphrase(passphrase: string, repeat: string): PassphraseCheck {
  const length = Array.from(passphrase).length;
  if (length < PASSPHRASE_MIN) {
    const more = PASSPHRASE_MIN - length;
    return { ok: false, hint: `Use at least ${PASSPHRASE_MIN} characters (${more} more).` };
  }
  if (passphrase !== repeat) {
    return { ok: false, hint: 'The two passphrases don’t match yet.' };
  }
  if (length >= 20 || (length >= 16 && /\s/.test(passphrase))) {
    return { ok: true, strength: 'strong', hint: 'Strong. You’ll need this passphrase to open the key file.' };
  }
  return { ok: true, strength: 'good', hint: 'Good. A longer phrase is stronger.' };
}

/** The last four characters of a key, the part the user is asked to type back. */
export function lastFour(secretKey: string): string {
  const trimmed = secretKey.trim();
  return trimmed.slice(-4);
}

/** Hides everything but the last four characters, keeping the length visible. */
export function maskKey(secretKey: string): string {
  const trimmed = secretKey.trim();
  const hidden = Math.max(0, trimmed.length - 4);
  return '•'.repeat(hidden) + trimmed.slice(-4);
}

/** Typed answers are compared without spaces or case. */
export function matchesLastFour(secretKey: string, typed: string): boolean {
  const normalise = (value: string) => value.replace(/\s+/g, '').toUpperCase();
  return normalise(typed) !== '' && normalise(typed) === normalise(lastFour(secretKey));
}
