/** argv that opens `url` in the default browser, or null on platforms we do not know. */
export function browserOpenCommand(url: string, platform: NodeJS.Platform | string): string[] | null {
  if (platform === 'linux') return ['xdg-open', url]
  if (platform === 'darwin') return ['open', url]
  // The empty string is the window title `start` would otherwise take from the URL.
  if (platform === 'win32') return ['cmd', '/c', 'start', '', url]
  return null
}

type Spawner = (
  argv: string[],
  options: { stdin: 'ignore'; stdout: 'ignore'; stderr: 'ignore'; windowsHide: boolean }
) => { exited: Promise<number> }

/**
 * Best-effort: opens the UI in the browser. Never throws; a missing opener
 * (no xdg-open on a headless Linux box) just means nothing opens.
 */
export function openUrlInBrowser(
  url: string,
  deps: { platform?: NodeJS.Platform | string; spawn?: Spawner } = {}
): boolean {
  const platform = deps.platform ?? process.platform;
  const argv = browserOpenCommand(url, platform);
  if (!argv) return false;
  const spawn: Spawner = deps.spawn ?? ((cmd, options) => Bun.spawn(cmd, options));
  try {
    // windowsHide: `cmd /c start` would otherwise flash a console window.
    const proc = spawn(argv, {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      windowsHide: true,
    });
    proc.exited.catch(() => {});
    return true;
  } catch {
    return false;
  }
}
