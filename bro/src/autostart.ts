import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BroConfig } from './config';

export type AutostartStatus = {
  supported: boolean;
  enabled: boolean;
  path: string | null;
  hint: string;
};

const AUTOSTART_ENV = 'LAZYBRO_AUTOSTART=1';

/** Argument the desktop app is launched with at login: it starts in the tray, no window. */
export const DESKTOP_AUTOSTART_ARG = '--autostart';

export type AutostartEnv = { LAZYBRO_DESKTOP_EXE?: string };

function currentAutostartEnv(): AutostartEnv {
  return { LAZYBRO_DESKTOP_EXE: process.env.LAZYBRO_DESKTOP_EXE };
}

/**
 * Absolute path of the desktop app, exported by the tray shell as
 * LAZYBRO_DESKTOP_EXE, or null when this agent runs headless. A relative path is
 * ignored: a login item cannot resolve it.
 */
export function desktopExeFromEnv(env: AutostartEnv = currentAutostartEnv()): string | null {
  const exe = env.LAZYBRO_DESKTOP_EXE?.trim();
  if (!exe) return null;
  return path.isAbsolute(exe) || /^[A-Za-z]:[\\/]/.test(exe) ? exe : null;
}

/** Login-item argv: the desktop app with --autostart, or the headless agent. */
export function autostartArguments(desktopExe: string | null, headless: string[]): string[] {
  return desktopExe ? [desktopExe, DESKTOP_AUTOSTART_ARG] : headless;
}

/**
 * Decide whether this process is a compiled standalone executable (a released
 * LazyBro binary) or Bun running the TypeScript source.
 *
 * Bun 1.5's `Bun.isStandaloneExecutable` is authoritative, including binaries
 * under paths containing "bun" (e.g. /home/bunny/lazybro). Older Bun runtimes
 * lack the property; fall back to the historical execPath heuristic there.
 */
export function resolveCompiledBinary(
  execPath: string | undefined,
  standalone: boolean | undefined
): string | null {
  if (!execPath) return null;
  if (typeof standalone === 'boolean') return standalone ? execPath : null;
  return !execPath.includes('bun') ? execPath : null;
}

export function compiledBinary(): string | null {
  const flag = (Bun as { isStandaloneExecutable?: unknown }).isStandaloneExecutable;
  return resolveCompiledBinary(
    process.execPath,
    typeof flag === 'boolean' ? flag : undefined
  );
}

function programArguments(): string[] {
  const bin = compiledBinary();
  if (bin) return [bin];
  return ['bun', path.resolve(import.meta.dir, 'main.ts')];
}

/**
 * systemd ExecStart for the given argv. Each argument is double-quoted with `\` and `"`
 * escaped; `%` is doubled (a specifier otherwise) and `$` is doubled (variable expansion
 * otherwise). Paths with spaces or those characters survive intact.
 */
export function systemdExecLine(args: string[]): string {
  return args
    .map((arg) => `"${arg.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%').replace(/\$/g, () => '$$')}"`)
    .join(' ');
}

export function linuxSystemdUnitPath(): string {
  return path.join(os.homedir(), '.config', 'systemd', 'user', 'lazybro.service');
}

function linuxDesktopPath(): string {
  return path.join(os.homedir(), '.config', 'autostart', 'lazybro.desktop');
}

export function macosLaunchAgentPath(): string {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', 'ar.zic.lazybro.plist');
}

export function windowsStartupBatPath(): string {
  return path.join(
    process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'LazyBro.bat'
  );
}

export function linuxSystemdUnit(execLine: string): string {
  return [
    '[Unit]',
    'Description=LazyBro — LazyBackup Bro Space agent',
    'After=default.target',
    '',
    '[Service]',
    'Type=simple',
    'Environment=LAZYBRO_AUTOSTART=1',
    `ExecStart=${execLine}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/**
 * Exec= value for a .desktop file: each argument is double-quoted with the
 * quoting escapes (\" \\ \` \$) and %-codes doubled, then the whole value gets the
 * file-level backslash escape. Paths with spaces survive intact.
 */
export function desktopEntryExec(args: string[]): string {
  const quoted = args
    .map((a) => `"${a.replace(/[\\"`$]/g, '\\$&').replace(/%/g, '%%')}"`)
    .join(' ');
  return quoted.replace(/\\/g, '\\\\');
}

/** XDG autostart entry (the desktop app's login item on Linux). */
export function linuxDesktopEntry(args: string[]): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=LazyBro',
    `Exec=${desktopEntryExec(args)}`,
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

export function macosLaunchAgentPlist(args: string[]): string {
  const argXml = args
    .map((a) => `    <string>${escapeXml(a)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ar.zic.lazybro</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>LAZYBRO_AUTOSTART</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

export function windowsStartupBat(exePath: string): string {
  // cmd expands %VAR% even inside quotes, so a literal % is doubled (as in the desktop script).
  const exe = exePath.replace(/%/g, '%%');
  return [
    '@echo off',
    'set LAZYBRO_AUTOSTART=1',
    `start "LazyBro" /min "${exe}"`,
    '',
  ].join('\r\n');
}

/** Startup-folder script for the desktop app: `start` hands it off and the script ends. */
export function windowsDesktopStartupBat(exePath: string): string {
  // cmd expands %VAR% even inside quotes, so a literal % is doubled.
  const exe = exePath.replace(/%/g, '%%');
  return ['@echo off', `start "" "${exe}" ${DESKTOP_AUTOSTART_ARG}`, ''].join('\r\n');
}

/** Status hint; the desktop app wording applies whenever LAZYBRO_DESKTOP_EXE is set. */
export function autostartHint(platform: string, desktop: boolean): string {
  if (desktop) return 'Opens the LazyBro app in your tray when you log in';
  if (platform === 'linux') {
    return 'Creates a systemd --user unit (~/.config/systemd/user/lazybro.service)';
  }
  if (platform === 'darwin') return 'Installs a LaunchAgent so LazyBro starts at login';
  if (platform === 'win32') return 'Adds a hidden-start LazyBro.bat to the Windows Startup folder';
  return 'Autostart helpers are available on Linux, macOS, and Windows.';
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function trySpawn(argv: string[]): void {
  try {
    Bun.spawnSync(argv, { stdout: 'ignore', stderr: 'ignore' });
  } catch {
    /* optional helper */
  }
}

export function getAutostartStatus(env: AutostartEnv = currentAutostartEnv()): AutostartStatus {
  const desktop = desktopExeFromEnv(env) !== null;
  if (process.platform === 'linux') {
    const p = linuxSystemdUnitPath();
    const legacy = linuxDesktopPath();
    return {
      supported: true,
      enabled: fs.existsSync(p) || fs.existsSync(legacy),
      path: fs.existsSync(p) ? p : fs.existsSync(legacy) ? legacy : p,
      hint: autostartHint('linux', desktop),
    };
  }
  if (process.platform === 'darwin') {
    const p = macosLaunchAgentPath();
    return {
      supported: true,
      enabled: fs.existsSync(p),
      path: p,
      hint: autostartHint('darwin', desktop),
    };
  }
  if (process.platform === 'win32') {
    const p = windowsStartupBatPath();
    return {
      supported: true,
      enabled: fs.existsSync(p),
      path: p,
      hint: autostartHint('win32', desktop),
    };
  }
  return {
    supported: false,
    enabled: false,
    path: null,
    hint: autostartHint(process.platform, desktop),
  };
}

/** Removes the systemd unit so the desktop app's XDG entry is the only login item. */
function retireSystemdUnit(): void {
  const p = linuxSystemdUnitPath();
  if (!fs.existsSync(p)) return;
  // No --now: a unit running right now (the UI may be served by it) keeps running until next login.
  trySpawn(['systemctl', '--user', 'disable', 'lazybro.service']);
  try {
    fs.unlinkSync(p);
  } catch {
    /* ignore */
  }
  trySpawn(['systemctl', '--user', 'daemon-reload']);
}

export function enableAutostart(
  _cfg: BroConfig,
  env: AutostartEnv = currentAutostartEnv()
): AutostartStatus {
  const desktopExe = desktopExeFromEnv(env);
  const args = autostartArguments(desktopExe, programArguments());
  if (process.platform === 'linux') {
    if (desktopExe) {
      const p = linuxDesktopPath();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, linuxDesktopEntry(args));
      retireSystemdUnit();
      return getAutostartStatus(env);
    }
    const p = linuxSystemdUnitPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, linuxSystemdUnit(systemdExecLine(programArguments())));
    try {
      fs.unlinkSync(linuxDesktopPath());
    } catch {
      /* ignore legacy XDG entry */
    }
    trySpawn(['systemctl', '--user', 'daemon-reload']);
    trySpawn(['systemctl', '--user', 'enable', '--now', 'lazybro.service']);
    return getAutostartStatus(env);
  }
  if (process.platform === 'darwin') {
    const p = macosLaunchAgentPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, macosLaunchAgentPlist(args));
    trySpawn(['launchctl', 'unload', p]);
    trySpawn(['launchctl', 'load', p]);
    return getAutostartStatus(env);
  }
  if (process.platform === 'win32') {
    const p = windowsStartupBatPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (desktopExe) {
      fs.writeFileSync(p, windowsDesktopStartupBat(desktopExe));
    } else {
      const exe = compiledBinary() || args.join(' ');
      fs.writeFileSync(p, windowsStartupBat(exe));
    }
    return getAutostartStatus(env);
  }
  return getAutostartStatus(env);
}

export function disableAutostart(): AutostartStatus {
  if (process.platform === 'linux') {
    trySpawn(['systemctl', '--user', 'disable', '--now', 'lazybro.service']);
    for (const p of [linuxSystemdUnitPath(), linuxDesktopPath()]) {
      try {
        fs.unlinkSync(p);
      } catch {
        /* ignore */
      }
    }
  } else if (process.platform === 'darwin') {
    const p = macosLaunchAgentPath();
    trySpawn(['launchctl', 'unload', p]);
    try {
      fs.unlinkSync(p);
    } catch {
      /* ignore */
    }
  } else if (process.platform === 'win32') {
    try {
      fs.unlinkSync(windowsStartupBatPath());
    } catch {
      /* ignore */
    }
  }
  return getAutostartStatus();
}

export { AUTOSTART_ENV };
