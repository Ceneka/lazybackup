import { describe, expect, test } from 'bun:test'
import {
  autostartArguments,
  autostartHint,
  desktopEntryExec,
  desktopExeFromEnv,
  linuxDesktopEntry,
  linuxSystemdUnit,
  macosLaunchAgentPlist,
  resolveCompiledBinary,
  systemdExecLine,
  windowsDesktopStartupBat,
  windowsStartupBat,
} from './autostart'

const DESKTOP_EXE = '/home/me/Apps/LazyBro Desktop/lazybro-desktop'

describe('autostart wrappers', () => {
  test('linux systemd unit sets LAZYBRO_AUTOSTART and restarts on failure', () => {
    const unit = linuxSystemdUnit('"/usr/bin/lazybro"')
    expect(unit).toContain('Environment=LAZYBRO_AUTOSTART=1')
    expect(unit).toContain('ExecStart="/usr/bin/lazybro"')
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('WantedBy=default.target')
  })

  test('macOS LaunchAgent sets env and does not loop on successful exit', () => {
    const plist = macosLaunchAgentPlist(['/Applications/lazybro'])
    expect(plist).toContain('<string>ar.zic.lazybro</string>')
    expect(plist).toContain('<key>LAZYBRO_AUTOSTART</key>')
    expect(plist).toContain('<string>1</string>')
    expect(plist).toContain('<key>SuccessfulExit</key>')
    expect(plist).toContain('<false/>')
    expect(plist).toContain('<string>/Applications/lazybro</string>')
  })

  test('Windows startup bat starts minimized with autostart env', () => {
    const bat = windowsStartupBat('C:\\LazyBro\\lazybro.exe')
    expect(bat).toContain('set LAZYBRO_AUTOSTART=1')
    expect(bat).toContain('start "LazyBro" /min')
    expect(bat).toContain('"C:\\LazyBro\\lazybro.exe"')
  })
})

describe('desktop app autostart', () => {
  test('exe comes from LAZYBRO_DESKTOP_EXE only when it is an absolute path', () => {
    expect(desktopExeFromEnv({ LAZYBRO_DESKTOP_EXE: DESKTOP_EXE })).toBe(DESKTOP_EXE)
    expect(desktopExeFromEnv({ LAZYBRO_DESKTOP_EXE: '  ' })).toBeNull()
    expect(desktopExeFromEnv({})).toBeNull()
    expect(desktopExeFromEnv({ LAZYBRO_DESKTOP_EXE: 'lazybro-desktop' })).toBeNull()
    expect(desktopExeFromEnv({ LAZYBRO_DESKTOP_EXE: 'C:\\Apps\\LazyBro.exe' })).toBe(
      'C:\\Apps\\LazyBro.exe'
    )
  })

  test('login argv is the desktop app with --autostart, else the headless agent', () => {
    expect(autostartArguments(DESKTOP_EXE, ['bun', 'main.ts'])).toEqual([
      DESKTOP_EXE,
      '--autostart',
    ])
    expect(autostartArguments(null, ['bun', 'main.ts'])).toEqual(['bun', 'main.ts'])
  })

  test('macOS LaunchAgent starts the desktop app with --autostart', () => {
    const plist = macosLaunchAgentPlist(autostartArguments(DESKTOP_EXE, ['bun', 'main.ts']))
    expect(plist).toContain(`<string>${DESKTOP_EXE}</string>`)
    expect(plist).toContain('<string>--autostart</string>')
    expect(plist).not.toContain('main.ts')
  })

  test('Windows Startup script launches the desktop app with --autostart and no env', () => {
    const bat = windowsDesktopStartupBat('C:\\Program Files\\LazyBro\\LazyBro.exe')
    expect(bat.startsWith('@echo off\r\n')).toBe(true)
    expect(bat).toContain('start "" "C:\\Program Files\\LazyBro\\LazyBro.exe" --autostart')
    expect(bat).not.toContain('LAZYBRO_AUTOSTART')
  })

  test('Windows Startup script escapes % so cmd does not expand it', () => {
    const bat = windowsDesktopStartupBat('C:\\100%\\LazyBro.exe')
    expect(bat).toContain('start "" "C:\\100%%\\LazyBro.exe" --autostart')
  })

  test('XDG entry launches the desktop app with --autostart and is enabled', () => {
    const entry = linuxDesktopEntry([DESKTOP_EXE, '--autostart'])
    expect(entry).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=LazyBro',
        `Exec="${DESKTOP_EXE}" "--autostart"`,
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n')
    )
  })

  test('Exec quoting keeps spaces and escapes reserved characters', () => {
    expect(desktopEntryExec(['/opt/My App/lazy"bro', '--autostart'])).toBe(
      '"/opt/My App/lazy\\\\"bro" "--autostart"'
    )
    expect(desktopEntryExec(['/opt/$HOME`x`/app'])).toBe('"/opt/\\\\$HOME\\\\`x\\\\`/app"')
    expect(desktopEntryExec(['/opt/100%/app'])).toBe('"/opt/100%%/app"')
    expect(desktopEntryExec(['C:\\apps\\lazybro'])).toBe('"C:\\\\\\\\apps\\\\\\\\lazybro"')
  })

  test('hint describes the tray app whenever the desktop exe is set', () => {
    const tray = 'Opens the LazyBro app in your tray when you log in'
    expect(autostartHint('linux', true)).toBe(tray)
    expect(autostartHint('darwin', true)).toBe(tray)
    expect(autostartHint('win32', true)).toBe(tray)
    expect(autostartHint('linux', false)).toBe(
      'Creates a systemd --user unit (~/.config/systemd/user/lazybro.service)'
    )
    expect(autostartHint('darwin', false)).toBe('Installs a LaunchAgent so LazyBro starts at login')
  })
})

describe('compiled binary detection', () => {
  test('Bun.isStandaloneExecutable wins even when the path contains bun', () => {
    expect(resolveCompiledBinary('/home/bunny/lazybro', true)).toBe('/home/bunny/lazybro')
    expect(resolveCompiledBinary('/usr/local/bin/lazybro', true)).toBe('/usr/local/bin/lazybro')
    expect(resolveCompiledBinary('/opt/lazybro', false)).toBeNull()
  })

  test('falls back to the execPath heuristic when the flag is unavailable', () => {
    expect(resolveCompiledBinary('/usr/local/bin/lazybro', undefined)).toBe('/usr/local/bin/lazybro')
    expect(resolveCompiledBinary('/home/bunny/lazybro', undefined)).toBeNull()
    expect(resolveCompiledBinary('/usr/bin/bun', undefined)).toBeNull()
    expect(resolveCompiledBinary(undefined, undefined)).toBeNull()
    expect(resolveCompiledBinary('', true)).toBeNull()
  })
})

describe('escaping in generated launch files', () => {
  test('systemd ExecStart escapes % (specifiers), $ (expansion), quotes and backslashes', () => {
    const line = systemdExecLine(['/opt/Lazy%20Bro/lazybro', '/data/a$HOME/"x"\\y']);
    expect(line).toBe('"/opt/Lazy%%20Bro/lazybro" "/data/a$$HOME/\\"x\\"\\\\y"');
  });

  test('systemd ExecStart keeps a plain path and spaces intact', () => {
    expect(systemdExecLine(['/usr/bin/lazy bro'])).toBe('"/usr/bin/lazy bro"');
  });

  test('the headless Windows startup script doubles % so cmd does not expand it', () => {
    const bat = windowsStartupBat('C:\\Apps\\100%\\lazybro.exe');
    expect(bat).toContain('start "LazyBro" /min "C:\\Apps\\100%%\\lazybro.exe"');
  });
});
