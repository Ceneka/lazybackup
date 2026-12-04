# LazyBro desktop

A Tauri 2 shell around the LazyBro agent. It adds what a Bun binary cannot: a
system tray icon, a native window, single-instance handling and installers.

The agent (`bro/src`, compiled with `bun build --compile`) stays the single source of
truth for pairing, sync and backup. The shell only spawns it, shows its web UI in a
window, and stops it when the user quits.

Headless servers keep using the plain CLI binaries from `bro/dist` (still released
as before). They do not need this shell.

## Layout

```
bro/desktop/
  package.json          # bun scripts: sidecar, tauri, build, dev
  scripts/prepare-sidecar.ts   # compiles bro/src/main.ts into the Tauri sidecar
  dist-placeholder/     # static "Starting LazyBro…" page (Tauri needs a frontendDist)
  src-tauri/
    Cargo.toml          # crate lazybro-desktop
    tauri.conf.json     # productName LazyBro, identifier ar.zic.lazybro, bundles
    capabilities/       # empty: the remote LazyBro page gets no Tauri IPC
    icons/              # generated from public/logo.png
    binaries/           # generated sidecar (gitignored)
    src/
      main.rs           # plugins, tray setup, run-event handling
      sidecar.rs        # spawn, protocol, restart/backoff, attach, quit
      window.rs         # the single "main" window; close hides it
      tray.rs           # tray icon and menu
      api.rs            # HTTP calls to the local API (127.0.0.1 only)
      state.rs          # shared state (URL, token, child process)
      paths.rs          # LazyBro data dir, for the log path in dialogs
```

## Prerequisites

- Rust (stable) and Bun.
- Linux only, system packages for Tauri's WebKit stack:
  `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`
  (plus `pkg-config` and a C toolchain, as Tauri's Linux prerequisites list them).
- Windows: WebView2 (preinstalled on current Windows 10/11) and the MSVC build tools.
- macOS: Xcode command line tools.

## Build

```bash
cd bro/desktop
bun install
bun run build           # sidecar for this machine, then `tauri build`
```

`bun run sidecar` alone compiles the agent for the host triple. To build for another
target (the Tauri sidecar name must match the target triple):

```bash
bun run scripts/prepare-sidecar.ts --target x86_64-pc-windows-msvc
bun run tauri build --target x86_64-pc-windows-msvc
```

Supported triples and their Bun targets:

| Rust triple | Bun target |
|---|---|
| `x86_64-pc-windows-msvc` | `bun-windows-x64` |
| `x86_64-apple-darwin` | `bun-darwin-x64` |
| `aarch64-apple-darwin` | `bun-darwin-arm64` |
| `x86_64-unknown-linux-gnu` | `bun-linux-x64` |
| `aarch64-unknown-linux-gnu` | `bun-linux-arm64` |

Development: `bun run dev` (rebuilds the sidecar, then runs `tauri dev`).

### Where the bundles land

Under `src-tauri/target/release/bundle/` (or `target/<triple>/release/bundle/` with
`--target`):

- `nsis/` — Windows installer `.exe`, per-user install (no admin rights)
- `macos/LazyBro.app` and `dmg/` — macOS app and disk image
- `appimage/` and `deb/` — Linux

Bundle formats are limited to the host OS by Tauri. Build each platform on its own
machine or in CI.

## Behaviour

- **Tray icon** (tooltip "LazyBro"): Open LazyBro, Sync now, Quit LazyBro. Left-click
  opens the window on Windows and macOS.
- **Window**: one window labelled `main`, about 1000×760, minimum 420×520. Closing it
  hides it. Only Quit ends the shell.
- **Single instance**: a second launch shows the existing window.
- **Autostart**: the agent writes login entries that start the shell with `--autostart`.
  Those start in the tray only; a normal launch opens the window once the agent is up.
- **Sync now** and **Quit** call the agent's local API. Quit asks the agent to stop
  (`POST /api/quit`), waits up to 5 s, kills it if still alive, then exits the shell.
- **Crashes**: if the agent exits non-zero it is restarted after 2 s, 5 s, 15 s and
  30 s. After 5 crashes in 10 minutes the shell stops restarting and shows a dialog
  pointing at `lazybro.log` in the data directory.
- **Attached mode**: if a LazyBro is already serving the same data folder, the shell
  attaches to it instead of starting a second agent. It checks `/api/health` every 30 s
  and quits if the agent stops answering.
- **Port**: the agent tries its usual port (3789 unless `config.json` says otherwise). If
  that port is busy, it listens on a free port for this run and reports that port in
  `ready`. The chosen port is not saved, so the next start tries the usual port again.

The shell's own diagnostics go to stderr, which is hidden in Windows release builds.
The agent's log file is the place to look.

## Sidecar protocol

The shell starts the sidecar with `LAZYBRO_DESKTOP=1` and
`LAZYBRO_DESKTOP_EXE=<absolute path of the shell executable>`. In desktop mode the
agent never opens a browser. It prints exactly one protocol line to **stdout** (its
log goes to the log file, not stdout). The line is `LAZYBRO_DESKTOP ` followed by
single-line JSON:

| Line | Meaning | Shell action |
|---|---|---|
| `{"event":"ready","url":"http://127.0.0.1:3789","token":"…"}` | Serving; keeps running | Show or refresh the window; the shell owns the process |
| `{"event":"already-running","url":"…","token":"…"}` | Another working LazyBro serves here; the agent exits 0 | Attach to it, show the window |
| `{"event":"port-in-use","port":3789}` | Port taken by something that is not a LazyBro; only when `LAZYBRO_PORT` pins the port (otherwise the agent takes a free port); exits 0 | Error dialog, then quit |
| `{"event":"locked","pid":4321}` | The data folder is in use by a process (pid) that does not answer, so this agent stops without touching it; exits 0 | Error dialog naming the pid, then quit |

The data folder holds `lazybro.lock` (pid and URL of the running agent). The agent takes
it before it opens the database. A second agent on the same folder reports
`already-running` when the first answers, `locked` when the first is alive but silent,
and takes over only when the first is gone. A crash leaves the file behind; the next
start removes it.

Exit code 0 from the agent without one of the lines above means the user chose Quit in
the web UI, so the shell quits too. A non-zero exit is a crash (see above).

Local API calls use `http://127.0.0.1:<port>` with `X-LazyBro-Token: <token>`. Non-GET
requests also send `X-LazyBro-Csrf: 1` and `Content-Type: application/json` with a JSON
body (`{}`). The endpoints the shell uses are `GET /api/health`, `POST /api/sync` and
`POST /api/quit`.

## Notes

- The remote LazyBro page never gets Tauri IPC. `capabilities/default.json` grants
  nothing, and the shell's work (sidecar spawn, tray, dialogs) runs in Rust.
- Plain HTTP to 127.0.0.1 only; the HTTP client is built without TLS.
- `bro/desktop/node_modules`, `src-tauri/binaries/`, `src-tauri/target/` and
  `src-tauri/gen/` are gitignored.
