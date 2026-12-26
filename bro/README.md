# LazyBro

Lend a folder to a friend who runs LazyBackup. Install LazyBro, paste their invite, choose a folder, leave it running. Everything your friend stores is encrypted before it reaches your computer — you can’t open it.

## Install

**From source (with [Bun](https://bun.sh)):**

```bash
cd bro
bun install
bun run dev
```

Or download the desktop app from the [LazyBro release](https://github.com/Ceneka/lazybackup/releases/tag/lazybro). The desktop app is the normal install: it lives in the tray, opens a window, and updates itself.

- Windows installer: https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-setup-windows-x64.exe
- macOS Apple Silicon: https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-macos-arm64.dmg
- macOS Intel: https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-macos-x64.dmg
- Linux AppImage: https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-linux-x64.AppImage
- Linux .deb (Debian/Ubuntu): https://github.com/Ceneka/lazybackup/releases/download/lazybro/LazyBro-linux-x64.deb

**Windows:** run the installer. SmartScreen may say *Windows protected your PC* because the build is not code-signed yet: click **More info**, then **Run anyway**.

**macOS:** open the `.dmg` and drag LazyBro into Applications. The app is not notarized yet, so the first time macOS may say it *is damaged* or *can’t be opened*. Open Terminal and run this once, then open LazyBro again:

```bash
xattr -cr /Applications/LazyBro.app
```

If macOS shows an *unverified developer* dialog instead, open System Settings → Privacy & Security and click **Open Anyway**.

**Linux:** make the AppImage runnable and start it, or install the `.deb`:

```bash
chmod +x LazyBro-linux-x64.AppImage && ./LazyBro-linux-x64.AppImage
# or, on Debian/Ubuntu:
sudo apt install ./LazyBro-linux-x64.deb
```

From this version on the desktop app updates itself. If you run the old command-line binary, download the desktop app once.

**Command line and servers (no window)** — for servers, headless machines, and Linux ARM64 (which has no desktop app yet):

- Linux x64: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-linux-x64
- Linux ARM64: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-linux-arm64
- macOS Apple Silicon: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-darwin-arm64
- macOS Intel: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-darwin-x64
- Windows: https://github.com/Ceneka/lazybackup/releases/download/lazybro/lazybro-windows-x64.exe

Every release also publishes a `SHA256SUMS` file. Verify your download from the same folder (only the files you downloaded are checked):

```bash
curl -fsSLO https://github.com/Ceneka/lazybackup/releases/download/lazybro/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
```

On macOS use `shasum -a 256 -c SHA256SUMS --ignore-missing`; on Windows compare `certutil -hashfile LazyBro-setup-windows-x64.exe SHA256` (or `lazybro-windows-x64.exe` for the command-line build) with the matching line.

The command-line build opens a page on your computer (`http://127.0.0.1:3789`). If it is already running, a second launch (for example, double-clicking it again) opens that page in your browser and exits. The desktop app opens its window instead.

On Windows the command-line build runs without a console window, so there is no terminal output to read. Use the page to quit, and see the log file below when something goes wrong.

## Setup

1. **Your name** — so your friend knows it’s you.
2. **Paste the invite your friend sent you** — the whole message is fine; it contains a code that starts with `lb1.`
3. **Choose a folder** — LazyBro suggests your home folder, Documents, Desktop, and any external disks, with free space for each. You can also type a full path. The folder is created if it doesn’t exist.

When you’re connected, a short guided flow walks you through the folder, start at login and speed limit (you can skip it). After that, LazyBro shows how much space you’re lending, how much is in use, and when it last checked in. Turn on **Start LazyBro when I log in** so your friend’s backups keep working after a restart.

## Everyday use

- Keep LazyBro running (or let it start at login). Restores and new backups only move while it’s open.
- The status header at the top tells you whether the connection is healthy, and shows what LazyBro is doing right now: checking in, downloading a backup (with progress), removing an old copy, or idle.
- When your friend asks to verify their backups, LazyBro reads the files stored here from disk and reports their sizes and SHA-256 hashes. It never uploads backup contents for a check.
- **Overview** lists the backups your friend has stored here. **My backups** backs up your own folders (see below). **Settings** holds the folder, start at login, transfer speed, your name, your backup key and disconnect. **About** has the version, the log file and Quit.
- Your friend never sees the contents of what’s stored — only encrypted files.
- If your friend’s LazyBackup is offline for a bit, LazyBro quietly retries.

## My backups

LazyBro can also back up your own folders to the same friend’s LazyBackup. Each backup is encrypted on this computer before it leaves, and only your backup key opens it.

- **Add folder** — pick a folder, optionally give it a name, choose when it backs up (every day at a time you pick, or every few hours) and how many versions to keep (1 to 100, 3 by default).
- **Back up now** starts a backup straight away and shows its progress. Backups and restores run one at a time.
- **Versions** lists the copies your friend stores for that folder. **Restore…** writes a copy into a new or empty folder you choose. LazyBro never writes over files you already have. **Delete** removes one copy.
- **Remove** takes a folder off the list. If the folder has copies on your friend’s LazyBackup, LazyBro asks what to do with them: **Remove and delete its backups on {host}** (the default; it can’t be undone), or **Remove from this list but keep the backups on {host}**. Kept backups stay there until you bring them back with **Look for my backups** (see below). Your files on this computer are never touched.
- After each new backup, the oldest copies beyond the number you keep are removed from your friend’s LazyBackup.
- After a failed backup the folder shows **Will retry at HH:MM**: the scheduled backup is retried after a short wait, never later than its next normal time.
- Files that vanish or are locked while a backup runs are skipped, and the run still finishes. The card then says **Done, with N warnings**; open it to see which files were skipped. A restore shows the same kind of note for anything it could not write exactly, such as a link this computer does not allow or a name it had to change. The list is capped at 20 lines.
- If a folder suddenly has **no files** while earlier versions do (an unplugged drive, a sync app that signed out), the backup fails and nothing on your friend's LazyBackup changes. When you emptied it on purpose, press **Back up the empty folder** on its card. Automatic runs never do this for you.
- If some files or folders cannot be read, the backup still finishes, the card says so, and the newest version that could read everything is kept on top of the number you chose. If nothing at all can be read, the backup fails.
- A name this computer cannot store is changed on restore (for example `CON.txt` becomes `_CON.txt` on Windows) and listed as a note; the rest of the folder restores normally. An archive with an entry that would land outside the target folder is refused.
- **Look for my backups on {host}** (in Settings → **Your backup key**, and on My backups while the list is empty) asks your friend’s LazyBackup for every folder and backup your key can open. After a reinstall or on a new computer, this brings them back. A folder that comes back is **paused**: LazyBro can’t know whether its path still exists here, so check the path and turn on **Back up automatically**.
- Turn off **Back up automatically** to keep a folder for manual backups only; **Back up now** still works.
- If your friend pauses accepting backups, or the space you agreed on is full, the backup stops with a message. It can run again once your friend allows it.

### Your backup key

Before the first backup, LazyBro asks you to set up your backup key. The key is made the first time you save or show it, not before. Nobody else has it: not your friend, and not LazyBro’s developers. Without the key nobody can open your backups, including you.

The wizard asks how you want to keep it. Choose one, or both:

- **An encrypted key file** (`lazybro-key.age`), locked with a passphrase you choose (at least 12 characters). Keep it on a USB stick or somewhere off this computer.
- **A copy in your password manager**, as a Secure Note named “LazyBackup key”.

Then it asks you to show the key and type back its last four characters. That proves you saved a copy. The wizard does not show the whole key again, so save it before you confirm.

Settings → **Your backup key** can export a new key file, show the key, or import one. Import a key file (with its passphrase) or pasted key text on a new computer to restore your backups there. After an import, LazyBro looks for the backups that key can open on your friend’s LazyBackup and reports what it found. Importing a different key, when you already have one in use, asks you to confirm the replacement. Your current key is kept so older backups still open.

If you lose both the key file and the password-manager copy, your backups cannot be restored, and nobody can recover them for you.

## Changing the folder

You can change the folder while nothing is stored yet; LazyBro checks that it can write there first.

Once backups are stored, changing the folder is locked: moving the folder without moving the encrypted files would make those backups unreachable. **Disconnect first**, or move the files yourself to the new folder before changing the setting.

## Disconnect

**Disconnect from …** at the bottom of *Settings* removes the copies of your friend’s backups stored on this computer, forgets the connection, and stops sharing the folder. The folder itself stays where it is. Ask your friend first — they may still need those copies. Keep the invite message if you want to connect again later; otherwise your friend can send a new invite.

If you have folders in *My backups*, the disconnect also offers **Also delete my backups stored on …**. Tick it to remove your own backups from your friend’s LazyBackup too. If you leave it unticked, those backups stay on your friend’s disk and you can’t reach them from here. Your backup key stays on this computer either way, so keep a copy of it before you disconnect.

## Quit, reopen and logs

- **Quit LazyBro** is in the *About* tab. It asks first, then stops LazyBro. Closing the browser tab does **not** stop it. Restores and new backups only move while LazyBro is open, so quit only when you mean to.
- After quitting, open LazyBro again from the app (or double-click it) to restart.
- **Reopen the page:** starting LazyBro while it is already running opens the page in your browser and exits.
- **Log file:** `lazybro.log` in the data folder above (the path is shown in the *About* tab). It records startup, errors and crashes, and is the place to look when the Windows build shows no window. At startup, a log over 1 MiB is moved to `lazybro.log.1`.

## Troubleshooting

- **“That invite doesn’t look right”** — copy the whole message from your friend. The code inside starts with `lb1.`
- **“Can’t reach your friend’s LazyBackup”** — your friend’s address is wrong, their LazyBackup is off, or you’re on a different network. Ask them to check the address and send a new invite.
- **“…need more space than you agreed to lend”** — your friend’s backups reached the limit you agreed on. Ask them to keep fewer backups, or agree on a bigger limit (they create a new invite). LazyBro won’t receive new backups until there is room.
- **“This disk is full”** — the disk holding your folder ran out of space. Free some up; LazyBro retries automatically.
- **“Your friend removed this connection”** — ask them for a new invite, then disconnect here and connect again.
- **“Port 3789 is in use by another program (or a LazyBro that is not responding)”** (in `lazybro.log`) — something else holds the port, or an old LazyBro is hung. Close that program or quit the old LazyBro, then start LazyBro again. “LazyBro is already running at …” is the normal message when a working LazyBro is found. The desktop app does not stop on a busy port: it uses another free port for that run.
- **“Another LazyBro (pid N) is using … but not responding”** (in `lazybro.log`) — the data folder has a `lazybro.lock` file (it names the pid and URL of the LazyBro that uses the folder), and that process does not answer. Two copies never share one data folder. End the process (Task Manager on Windows, Activity Monitor on macOS, `kill` on Linux), then start LazyBro again. After a crash, the next start removes the stale lock by itself; delete `lazybro.lock` by hand only when LazyBro refuses to start and no LazyBro process is running.

Data lives in `~/.local/share/lazybro` (Linux), `~/Library/Application Support/LazyBro` (macOS), or `%APPDATA%\LazyBro` (Windows). The folder you share is separate and is the only place backup files are stored.

## Updates

Once a day, LazyBro checks GitHub for a newer release (about 30 seconds after it starts). The result is in `GET /api/status` under `update`. Set `LAZYBRO_UPDATE_CHECK=0` in the environment to turn the check off. Nothing else is sent to GitHub.

## Build binaries

Requires Bun 1.5 or newer. The command-line binaries are compiled ahead of time
with `--trim` (`bro/scripts/compile.ts`): no JIT, and only imported or embedded
files are included.

```bash
cd bro
bun install
bun run build
```

Outputs go to `bro/dist/lazybro-<platform>-<arch>` (for example
`lazybro-linux-x64`). By default only this machine's target is built: AOT cannot
cross-compile. Build each target on a native runner for it and pass `--target`:

```bash
bun run build:ui
bun run scripts/build.ts --target darwin-arm64
```

Targets: `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`,
`windows-x64` (or the `bun-…` names). A non-host target fails; `--no-aot` is a
development-only escape hatch for a cross-compiled JIT build (releases never use
it). Smoke-test a built binary with `bun run scripts/smoke-binary.ts <path>`.

## Web UI

The page is a React + Tailwind app in [`ui/`](./ui). It builds to one self-contained file, `src/ui/index.html` (CSS and JS inlined, no external requests), which is committed and embedded in the binaries. After changing anything under `ui/`:

```bash
bun run build:ui
```

`bun test` fails when the committed page is older than the sources, so commit the rebuilt `src/ui/index.html` with your change.

## Desktop app (tray)

The LazyBro desktop app (Windows installer, macOS dmg, Linux AppImage or deb; built in [`desktop/`](./desktop/README.md) with Tauri) runs the same agent with a tray icon (Open, Sync now, Quit) and a native window. Closing the window keeps LazyBro running in the tray; Quit stops it. Start at login opens the app in the tray.

The plain binaries above stay the choice for headless machines, where there is no tray or window.
