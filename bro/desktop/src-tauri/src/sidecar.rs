//! Runs the LazyBro agent as a sidecar and supervises it.
//!
//! The protocol lines are parsed in `protocol.rs` (see it for the events).
//! Exit 0 without a protocol event is an intentional stop: the shell quits too.
//! A non-zero exit is a crash: restart with backoff, give up after too many.

use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_shell::process::{CommandEvent, TerminatedPayload};
use tauri_plugin_shell::ShellExt;

use crate::protocol::{self, parse_protocol_line, Line, Protocol, NONCE_ENV};
use crate::state::Shared;
use crate::{api, nav, paths, window};

/// Passed by the autostart entry the agent writes at login.
pub const AUTOSTART_ARG: &str = "--autostart";
const SIDECAR_NAME: &str = "lazybro";

const CRASH_WINDOW: Duration = Duration::from_secs(10 * 60);
/// This many crashes inside CRASH_WINDOW and the shell stops restarting.
const CRASH_LIMIT: usize = 5;
/// Delay before restart after the Nth crash (index N-1). The last step is only
/// reached if CRASH_LIMIT is raised above 5.
const BACKOFF: [Duration; 5] = [
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(30),
    Duration::from_secs(60),
];

/// How often an attached (not owned) instance is health-checked.
const ATTACH_HEALTH_INTERVAL: Duration = Duration::from_secs(30);
const ATTACH_RECHECK_DELAY: Duration = Duration::from_secs(5);
/// How long Quit waits for an owned sidecar to exit after POST /api/quit.
const QUIT_GRACE: Duration = Duration::from_secs(5);

/// Starts the agent. Called once from setup, on the main thread.
pub fn start(app: &AppHandle) {
    let autostart = std::env::args().any(|arg| arg == AUTOSTART_ARG);
    app.state::<Shared>().lock().wants_window = !autostart;
    if let Err(message) = spawn(app) {
        fail_and_exit(
            app,
            format!("LazyBro could not start its agent.\n\n{message}"),
        );
    }
}

fn spawn(app: &AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe()
        .map_err(|error| format!("cannot find the shell executable: {error}"))?;
    // Fresh for every child: only this child can produce a protocol event the shell trusts.
    let nonce = protocol::new_nonce()?;
    let command = app
        .shell()
        .sidecar(SIDECAR_NAME)
        .map_err(|error| error.to_string())?
        .env("LAZYBRO_DESKTOP", "1")
        .env("LAZYBRO_DESKTOP_EXE", exe)
        .env(NONCE_ENV, nonce.as_str());
    let (events, child) = command.spawn().map_err(|error| error.to_string())?;

    let generation = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        inner.generation += 1;
        inner.child = Some(child);
        inner.generation
    };
    tauri::async_runtime::spawn(watch(app.clone(), generation, nonce, events));
    Ok(())
}

async fn watch(
    app: AppHandle,
    generation: u64,
    nonce: String,
    mut events: tauri::async_runtime::Receiver<CommandEvent>,
) {
    // Set by the protocol line. Such a process exits 0 by design, not as a stop.
    let mut expected_exit = false;
    // One protocol event per child. Once one is accepted, later ones are logged and
    // ignored, so nothing the agent prints afterwards can move the window.
    let mut accepted = false;
    while let Some(event) = events.recv().await {
        match event {
            CommandEvent::Stdout(line) => {
                let text = String::from_utf8_lossy(&line);
                match parse_protocol_line(&text, &nonce) {
                    // Other stdout lines are the agent's own log; its log file has them.
                    Line::Log => {}
                    Line::Untrusted(reason) => {
                        eprintln!("lazybro-desktop: ignored a line that looks like a protocol event ({reason})");
                    }
                    Line::Invalid(reason) => {
                        if accepted {
                            eprintln!(
                                "lazybro-desktop: ignored a second protocol event ({reason})"
                            );
                        } else {
                            accepted = true;
                            fail_and_exit(&app, invalid_event_message(reason));
                        }
                    }
                    Line::Event(_) if accepted => {
                        eprintln!("lazybro-desktop: ignored a second protocol event from one agent process");
                    }
                    Line::Event(event) => {
                        accepted = true;
                        match event {
                            Protocol::Ready { url, token } => {
                                on_endpoint(&app, generation, url, token, false);
                            }
                            Protocol::AlreadyRunning { url, token } => {
                                expected_exit = true;
                                on_endpoint(&app, generation, url, token, true);
                            }
                            Protocol::PortInUse { port } => {
                                expected_exit = true;
                                on_port_in_use(&app, generation, port);
                            }
                            Protocol::Locked { pid } => {
                                expected_exit = true;
                                on_locked(&app, generation, pid);
                            }
                        }
                    }
                }
            }
            CommandEvent::Stderr(line) => {
                eprintln!("lazybro: {}", String::from_utf8_lossy(&line).trim_end());
            }
            CommandEvent::Error(message) => eprintln!("lazybro-desktop: sidecar error: {message}"),
            CommandEvent::Terminated(payload) => {
                on_terminated(app, generation, payload, expected_exit);
                return;
            }
            _ => {}
        }
    }
}

/// Records the URL and token of a LazyBro that answers, then shows or refreshes the
/// window. `attached` is true when the process is another instance (already-running).
fn on_endpoint(app: &AppHandle, generation: u64, url: String, token: String, attached: bool) {
    let open = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        if inner.generation != generation || inner.quitting {
            return;
        }
        inner.url = Some(url.clone());
        inner.token = Some(token.clone());
        inner.allowed_origin = nav::origin_of(&url);
        std::mem::take(&mut inner.wants_window)
    };
    set_sync_enabled(app, true);
    window::point_at(app, &url);
    if open {
        window::show_main(app);
    }
    if attached {
        tauri::async_runtime::spawn(monitor_attached(app.clone(), url, token));
    }
}

fn on_port_in_use(app: &AppHandle, generation: u64, port: u16) {
    if app.state::<Shared>().lock().generation != generation {
        return;
    }
    fail_and_exit(
        app,
        format!(
            "Port {port} is in use by another program (or an older LazyBro that isn't responding). Close it in Task Manager / Activity Monitor and open LazyBro again."
        ),
    );
}

fn on_locked(app: &AppHandle, generation: u64, pid: u32) {
    if app.state::<Shared>().lock().generation != generation {
        return;
    }
    fail_and_exit(
        app,
        format!(
            "Another LazyBro (pid {pid}) is running but not responding. End it in Task Manager / Activity Monitor and open LazyBro again."
        ),
    );
}

fn on_terminated(app: AppHandle, generation: u64, payload: TerminatedPayload, expected_exit: bool) {
    let crashes = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        if inner.generation != generation {
            return;
        }
        inner.child = None;
        if inner.quitting {
            return;
        }
        if expected_exit {
            // Attached, or the port is taken. The attach monitor or the port dialog
            // handles it; the exit is not a crash.
            return;
        }
        inner.url = None;
        inner.token = None;
        // Nothing may navigate or call the commands until the next agent answers: a new
        // process could bind the same port. See `nav::decide` and `commands.rs`.
        inner.allowed_origin = None;
        let now = Instant::now();
        inner
            .crash_times
            .retain(|at| now.duration_since(*at) < CRASH_WINDOW);
        if payload.code == Some(0) {
            drop(inner);
            set_sync_enabled(&app, false);
            // Intentional stop, e.g. Quit in the web UI. The shell goes with it.
            app.exit(0);
            return;
        }
        inner.crash_times.push(now);
        inner.crash_times.len()
    };
    set_sync_enabled(&app, false);

    if crashes >= CRASH_LIMIT {
        fail_and_exit(
            &app,
            format!(
                "LazyBro stopped unexpectedly {crashes} times in 10 minutes, so it will not restart.\n\nSee the log file for details:\n{}",
                paths::log_file().display()
            ),
        );
        return;
    }
    let delay = BACKOFF[(crashes - 1).min(BACKOFF.len() - 1)];
    eprintln!(
        "lazybro-desktop: sidecar crashed (code {:?}, signal {:?}); restarting in {}s",
        payload.code,
        payload.signal,
        delay.as_secs()
    );
    tauri::async_runtime::spawn(restart_after(app, delay));
}

async fn restart_after(app: AppHandle, delay: Duration) {
    tokio::time::sleep(delay).await;
    if app.state::<Shared>().lock().quitting {
        return;
    }
    if let Err(message) = spawn(&app) {
        fail_and_exit(
            &app,
            format!(
                "LazyBro could not restart its agent.\n\n{message}\n\nSee the log file for details:\n{}",
                paths::log_file().display()
            ),
        );
    }
}

/// Attached mode: poll the instance we did not start. If it stops answering, quit.
async fn monitor_attached(app: AppHandle, url: String, token: String) {
    loop {
        tokio::time::sleep(ATTACH_HEALTH_INTERVAL).await;
        if app.state::<Shared>().lock().quitting {
            return;
        }
        if healthy(&url, &token).await {
            continue;
        }
        tokio::time::sleep(ATTACH_RECHECK_DELAY).await;
        if healthy(&url, &token).await {
            continue;
        }
        eprintln!("lazybro-desktop: attached LazyBro at {url} stopped answering; exiting");
        app.exit(0);
        return;
    }
}

async fn healthy(url: &str, token: &str) -> bool {
    let (url, token) = (url.to_string(), token.to_string());
    tauri::async_runtime::spawn_blocking(move || api::is_healthy(&url, &token))
        .await
        .unwrap_or(false)
}

/// Tray "Sync now". A no-op until a LazyBro is answering.
pub fn sync_now(app: &AppHandle) {
    let Some((url, token)) = endpoint(app) else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = api::sync_now(&url, &token) {
            eprintln!("lazybro-desktop: sync failed: {error}");
        }
    });
}

/// Tray "Quit LazyBro": stop the agent, then exit the shell.
pub fn quit(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        stop_agent(&app).await;
        app.exit(0);
    });
}

/// Stops the agent before an update is installed. Call `resume` if the install fails.
pub async fn stop_for_update(app: &AppHandle) {
    stop_agent(app).await;
}

/// Starts the agent again after a failed update install.
pub fn resume(app: &AppHandle) {
    {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        inner.quitting = false;
        inner.wants_window = true;
    }
    if let Err(message) = spawn(app) {
        fail_and_exit(
            app,
            format!("LazyBro could not restart its agent.\n\n{message}"),
        );
    }
}

/// Asks the agent to stop (`POST /api/quit`, also for an attached instance), waits up
/// to QUIT_GRACE for the owned child to exit, then kills it. `quitting` stays set, so
/// the exit is not treated as a crash and nothing restarts the agent.
async fn stop_agent(app: &AppHandle) {
    let endpoint = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        inner.quitting = true;
        inner.allowed_origin = None;
        inner.url.take().zip(inner.token.take())
    };
    set_sync_enabled(app, false);
    if let Some((url, token)) = endpoint {
        let _ = tauri::async_runtime::spawn_blocking(move || api::request_quit(&url, &token)).await;
    }
    let poll = Duration::from_millis(100);
    let attempts = QUIT_GRACE.as_millis() / poll.as_millis();
    for _ in 0..attempts {
        if app.state::<Shared>().lock().child.is_none() {
            break;
        }
        tokio::time::sleep(poll).await;
    }
    kill_owned(app).await;
}

/// Last step of the app: make sure no owned sidecar outlives the shell.
pub fn shutdown(app: &AppHandle) {
    app.state::<Shared>().lock().quitting = true;
    let child = app.state::<Shared>().lock().child.take();
    if let Some(child) = child {
        let _ = child.kill();
    }
}

async fn kill_owned(app: &AppHandle) {
    let child = app.state::<Shared>().lock().child.take();
    if let Some(child) = child {
        // CommandChild::kill waits for the process; keep that off the async workers.
        let _ = tauri::async_runtime::spawn_blocking(move || child.kill()).await;
    }
}

fn endpoint(app: &AppHandle) -> Option<(String, String)> {
    let shared = app.state::<Shared>();
    let inner = shared.lock();
    inner.url.clone().zip(inner.token.clone())
}

fn set_sync_enabled(app: &AppHandle, enabled: bool) {
    let item = app.state::<Shared>().lock().sync_item.clone();
    if let Some(item) = item {
        let _ = item.set_enabled(enabled);
    }
}

fn invalid_event_message(reason: &str) -> String {
    format!(
        "LazyBro's agent sent a start message the desktop shell refuses ({reason}).\n\nRestart LazyBro. If it keeps happening, see the log file:\n{}",
        paths::log_file().display()
    )
}

/// Error dialog, then exit with code 1. Non-blocking: this may run on the main thread.
fn fail_and_exit(app: &AppHandle, message: String) {
    app.state::<Shared>().lock().quitting = true;
    let handle = app.clone();
    app.dialog()
        .message(message)
        .title("LazyBro")
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}
