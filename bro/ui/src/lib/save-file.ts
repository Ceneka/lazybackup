// Saves a text file the user asked for (the encrypted key file). In the desktop
// app that is a native "Save as" dialog; in a browser it is a download.

import { isDesktopApp, saveTextFile } from './desktop';

export type SaveResult =
  | { kind: 'saved'; where: string }
  | { kind: 'downloaded' }
  | { kind: 'cancelled' };

export async function saveTextAsFile(filename: string, content: string): Promise<SaveResult> {
  if (isDesktopApp()) {
    const path = await saveTextFile(filename, content);
    return path ? { kind: 'saved', where: path } : { kind: 'cancelled' };
  }
  downloadText(filename, content);
  return { kind: 'downloaded' };
}

/** Browser download through a Blob. The object URL is released right after the click. */
export function downloadText(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
