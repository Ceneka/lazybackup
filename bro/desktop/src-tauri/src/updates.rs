//! Checks for a new LazyBro desktop release and installs it on request.
//!
//! The updater verifies each download against the public key in tauri.conf.json, so
//! the endpoint only has to serve the right files. A check runs about a minute after
//! start and then every 24 hours. Nothing is shown unless an update exists: the tray
//! item "Install update vX.Y.Z" is enabled and the page can read the same state.

use std::time::Duration;

use tauri::menu::MenuItem;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::sidecar;
use crate::state::Shared;

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// Starts the background check loop. Called once from setup.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        loop {
            if let Err(error) = check(&app).await {
                eprintln!("lazybro-desktop: update check failed: {error}");
            }
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

/// Asks the update endpoint for a newer release and records the answer. A failed check
/// keeps the previous answer.
pub async fn check(app: &AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let update = updater.check().await.map_err(|error| error.to_string())?;
    let version = update.as_ref().map(|update| update.version.clone());
    let item = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        inner.pending_update = update;
        inner.update_item.clone()
    };
    if let Some(item) = item {
        show_in_tray(&item, version.as_deref());
    }
    Ok(())
}

/// Installs the update found by the last check, then restarts the shell into it.
/// Returns an error only when nothing was installed; on success the process restarts
/// (on Windows the installer exits the process from inside `install`).
pub async fn install(app: &AppHandle) -> Result<(), String> {
    let update = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        if inner.installing {
            return Err("An update is already being installed.".into());
        }
        let Some(update) = inner.pending_update.clone() else {
            return Err("No update is available.".into());
        };
        inner.installing = true;
        update
    };
    let result = run_install(app, &update).await;
    if result.is_err() {
        app.state::<Shared>().lock().installing = false;
    }
    result
}

async fn run_install(app: &AppHandle, update: &Update) -> Result<(), String> {
    // Download before the agent stops: a failed download leaves LazyBro running.
    let bytes = update
        .download(|_, _| {}, || {})
        .await
        .map_err(|error| format!("The download failed: {error}"))?;
    sidecar::stop_for_update(app).await;
    if let Err(error) = update.install(&bytes) {
        sidecar::resume(app);
        return Err(format!("The installer failed: {error}"));
    }
    // macOS and Linux: the new bundle is in place. Restart into it.
    app.restart()
}

/// Tray "Install update": runs `install` and reports a failure in a dialog.
pub fn install_from_tray(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = install(&app).await {
            app.dialog()
                .message(format!(
                    "LazyBro could not install the update.\n\n{message}"
                ))
                .title("LazyBro")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
        }
    });
}

fn show_in_tray(item: &MenuItem<Wry>, version: Option<&str>) {
    let (text, enabled) = match version {
        Some(version) => (format!("Install update v{version}"), true),
        None => ("Install update".to_string(), false),
    };
    let _ = item.set_text(text);
    let _ = item.set_enabled(enabled);
}
