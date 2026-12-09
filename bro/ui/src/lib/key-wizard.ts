// The backup-key wizard as data: which steps a route goes through, which proof
// the user gives that the key is saved, and passphrase checks. Pure, so the flow
// can be tested without a page. The component owns the form values and the API calls.

export type KeyRoute = 'file' | 'copy' | 'both';

export type KeyWizardStep = 'intro' | 'route' | 'file' | 'copy' | 'confirm' | 'done';

/**
 * How the user proves the key is saved. `file`: re-open the key file they saved
 * and type its passphrase. `secret`: paste the whole key back from their password
 * manager (it is not on screen at that point).
 */
export type ProofKind = 'file' | 'secret';

const SEQUENCES: Record<KeyRoute, KeyWizardStep[]> = {
  file: ['intro', 'route', 'file', 'confirm', 'done'],
  copy: ['intro', 'route', 'copy', 'confirm', 'done'],
  both: ['intro', 'route', 'file', 'copy', 'confirm', 'done'],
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

/**
 * Where the wizard starts. A key that already exists on this computer (it is
 * made the first time the page opens) skips the intro and goes to the choice.
 */
export function startStep(keyExists: boolean): KeyWizardStep {
  return keyExists ? 'route' : 'intro';
}

/**
 * The proof for a route. A "both" user has the key file too, so the file is the
 * check; the password-manager route can only be checked by pasting the key back.
 */
export function proofFor(route: KeyRoute): ProofKind {
  return route === 'copy' ? 'secret' : 'file';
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

/** A pasted key with every whitespace character removed (keys never contain any). */
export function normaliseKeyText(text: string): string {
  return text.replace(/\s+/g, '');
}

const KEY_SHAPE = /^AGE-SECRET-KEY-1[A-Z0-9]{50,80}$/;

/** A cheap local check before asking the agent; the agent compares the whole key. */
export function looksLikeKey(text: string): boolean {
  return KEY_SHAPE.test(normaliseKeyText(text));
}
