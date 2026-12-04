//! Commands the LazyBro page may call through `window.__TAURI__.core.invoke`. Only the
//! capability `capabilities/agent-page.json` grants them, and only to the `main` window
//! while it shows the agent (see `nav.rs`). Each one is listed in `build.rs`.

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::state::Shared;
use crate::updates;

#[derive(Serialize)]
pub struct UpdateStatus {
    pub available: bool,
    pub version: Option<String>,
    pub current: String,
}

/// The result of the last update check. It does not reach the network itself.
#[tauri::command]
pub fn get_update(app: AppHandle) -> UpdateStatus {
    let version = app
        .state::<Shared>()
        .lock()
        .pending_update
        .as_ref()
        .map(|update| update.version.clone());
    UpdateStatus {
        available: version.is_some(),
        version,
        current: app.package_info().version.to_string(),
    }
}

/// Same flow as the tray item "Install update". Resolves only on failure.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    updates::install(&app).await
}

/// Native folder picker, parented to the calling window. `Ok(None)` when cancelled.
/// Errors if the chosen path is not valid UTF-8, since the page stores it as text.
#[tauri::command]
pub async fn pick_folder(
    window: WebviewWindow,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    // The dialog calls back on the main thread; an async command must not block on it.
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    let mut dialog = window.dialog().file().set_parent(&window);
    if let Some(directory) = default_path.filter(|path| !path.is_empty()) {
        dialog = dialog.set_directory(directory);
    }
    dialog.pick_folder(move |picked| {
        let _ = sender.try_send(picked);
    });
    let Some(picked) = receiver.recv().await else {
        return Ok(None);
    };
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|error| error.to_string())?;
    path.into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| "The selected folder has a path that is not valid text.".to_string())
}
