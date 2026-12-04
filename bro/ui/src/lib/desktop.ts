// Desktop-only helpers. The Tauri shell (bro/desktop) exposes its commands on
// window.__TAURI__ when the global Tauri API is enabled; in a browser the
// object is absent and every helper reports "not available".

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    __TAURI__?: { core?: { invoke?: Invoke } };
  }
}

export type DesktopUpdate = {
  available: boolean;
  version: string | null;
  current: string | null;
};

function invoker(): Invoke | null {
  try {
    const invoke = window.__TAURI__?.core?.invoke;
    return typeof invoke === 'function' ? invoke : null;
  } catch {
    return null;
  }
}

export function isDesktopApp(): boolean {
  return invoker() !== null;
}

/** A folder the user picked in the native dialog, or null when cancelled. */
export async function pickFolder(defaultPath: string): Promise<string | null> {
  const invoke = invoker();
  if (!invoke) return null;
  const result = await invoke('pick_folder', { defaultPath });
  return typeof result === 'string' && result.trim() !== '' ? result : null;
}

/**
 * Native "Save as" dialog, then writes `content` to the chosen file. Resolves to
 * the saved path, or null when the user cancelled. Throws when the write fails.
 */
export async function saveTextFile(defaultName: string, content: string): Promise<string | null> {
  const invoke = invoker();
  if (!invoke) throw new Error('Saving from the browser downloads the file instead.');
  const result = await invoke('save_text_file', { defaultName, content });
  return typeof result === 'string' && result.trim() !== '' ? result : null;
}

/**
 * Native "Open" dialog, filtered to key files, then the chosen file's text. Resolves
 * to null when the user cancelled. Throws when the file is too large or unreadable.
 */
export async function openTextFile(): Promise<string | null> {
  const invoke = invoker();
  if (!invoke) throw new Error('Choosing a file from the browser uses the file picker instead.');
  const result = await invoke('open_text_file');
  return typeof result === 'string' ? result : null;
}

export async function getUpdate(): Promise<DesktopUpdate | null> {
  const invoke = invoker();
  if (!invoke) return null;
  const result = (await invoke('get_update')) as Partial<DesktopUpdate> | null;
  if (!result || typeof result !== 'object') return null;
  return {
    available: result.available === true,
    version: typeof result.version === 'string' ? result.version : null,
    current: typeof result.current === 'string' ? result.current : null,
  };
}

export async function installUpdate(): Promise<void> {
  const invoke = invoker();
  if (!invoke) throw new Error('Updates are installed from the LazyBro desktop app.');
  await invoke('install_update');
}
