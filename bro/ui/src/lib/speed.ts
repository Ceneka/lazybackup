// Transfer speed presets. Values are KB/s, as the agent stores them.

export const SPEED_PRESETS: ReadonlyArray<{ kbps: number; label: string }> = [
  { kbps: 0, label: 'Unlimited' },
  { kbps: 1024, label: '1 MB/s' },
  { kbps: 5120, label: '5 MB/s' },
  { kbps: 10240, label: '10 MB/s' },
  { kbps: 25600, label: '25 MB/s' },
  { kbps: 51200, label: '50 MB/s' },
];

export const CUSTOM_SPEED = 'custom';
export const CUSTOM_MB_MIN = 0.1;
export const CUSTOM_MB_MAX = 976;

export function isPresetSpeed(kbps: number): boolean {
  return SPEED_PRESETS.some((preset) => preset.kbps === kbps);
}

/** The select value that shows a stored limit: a preset, or "custom". */
export function speedSelectValue(kbps: number): string {
  return isPresetSpeed(kbps) ? String(kbps) : CUSTOM_SPEED;
}

/** The custom-MB input text for a stored limit (empty for presets and unlimited). */
export function customSpeedText(kbps: number): string {
  if (isPresetSpeed(kbps) || !kbps) return '';
  return String(Math.round((kbps / 1024) * 10) / 10);
}

/** KB/s from the custom MB/s text, or null when it is not a valid limit. */
export function customSpeedToKbps(text: string): number | null {
  const mb = Number(text);
  if (!Number.isFinite(mb) || mb < CUSTOM_MB_MIN || mb > CUSTOM_MB_MAX) return null;
  return Math.round(mb * 1024);
}

export function speedLabel(kbps: number): string {
  if (!kbps) return 'Unlimited';
  return `${(kbps / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} MB/s`;
}

export function speedSavedMessage(kbps: number): string {
  if (!kbps) return 'Saved. No limit.';
  const mb = (kbps / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 });
  return `Saved. Limited to ${mb} MB/s.`;
}
