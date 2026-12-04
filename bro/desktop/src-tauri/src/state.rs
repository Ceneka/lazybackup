use std::sync::{Mutex, MutexGuard};
use std::time::Instant;

use tauri::menu::MenuItem;
use tauri::Wry;
use tauri_plugin_shell::process::CommandChild;
use tauri_plugin_updater::Update;

/// Everything the shell knows about the LazyBro it talks to. Guarded by one mutex;
/// never hold the guard across a blocking HTTP call or a window operation.
#[derive(Default)]
pub struct Inner {
    /// Base URL of the serving LazyBro, e.g. `http://127.0.0.1:3789`.
    pub url: Option<String>,
    /// Value for the `X-LazyBro-Token` header.
    pub token: Option<String>,
    /// The sidecar this shell spawned and still owns. None when attached to an
    /// existing instance, before the first spawn, and after it has exited.
    pub child: Option<CommandChild>,
    /// Bumped on every spawn. Events from an older child are ignored.
    pub generation: u64,
    /// Set once Quit or a fatal error starts: no restarts, no new windows.
    pub quitting: bool,
    /// Show the window once LazyBro answers (not for --autostart), or when the user
    /// asks for it before that.
    pub wants_window: bool,
    /// Crash times (non-zero exits) inside the last 10 minutes.
    pub crash_times: Vec<Instant>,
    /// "Sync now" menu item; enabled only while a LazyBro is answering.
    pub sync_item: Option<MenuItem<Wry>>,
    /// Origin (`http://127.0.0.1:<port>`) of the agent the window may show and whose
    /// page may call the commands. Cleared when the agent exits, crashes or is stopped
    /// for an update, so nothing navigates or calls in between; set again by the next
    /// validated `ready` (or `already-running`).
    pub allowed_origin: Option<String>,
    /// Newest release found by the last update check, installed by `updates::install`.
    pub pending_update: Option<Update>,
    /// True while an update is being downloaded or installed.
    pub installing: bool,
    /// "Install update" tray item; enabled only while `pending_update` is set.
    pub update_item: Option<MenuItem<Wry>>,
}

#[derive(Default)]
pub struct Shared(Mutex<Inner>);

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Inner> {
        // A panic while holding the lock must not take the whole tray down.
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
