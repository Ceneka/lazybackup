//! Commands the LazyBro page may call through `window.__TAURI__.core.invoke`. Only the
//! capability `capabilities/agent-page.json` grants them, and only to the `main` window
//! while it shows the agent (see `nav.rs`). Each one is listed in `build.rs`.
//!
//! Every command checks the calling webview first (`ensure_agent_page`): it must be the
//! `main` window and its page must be on the origin of the agent the shell currently
//! trusts. That still holds if the page or the capability were ever broader than meant.

use serde::Serialize;
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::files;
use crate::nav;
use crate::state::Shared;
use crate::{updates, window};

const NOT_ALLOWED: &str = "not allowed";

#[derive(Serialize)]
pub struct UpdateStatus {
    pub available: bool,
    pub version: Option<String>,
    pub current: String,
}

/// Refuses the call unless it comes from the `main` window while its page is on the
/// origin of the agent the shell trusts. An unknown page (or no agent) is refused too.
fn ensure_agent_page(window: &WebviewWindow) -> Result<(), String> {
    let page = window.url().map_err(|_| NOT_ALLOWED.to_string())?;
    let origin = window.state::<Shared>().lock().allowed_origin.clone();
    let is_main = window.label() == window::MAIN_LABEL;
    if nav::may_use_commands(is_main, &page, origin.as_deref()) {
        Ok(())
    } else {
        Err(NOT_ALLOWED.to_string())
    }
}

/// The result of the last update check. It does not reach the network itself.
#[tauri::command]
pub async fn get_update(window: WebviewWindow) -> Result<UpdateStatus, String> {
    ensure_agent_page(&window)?;
    let app = window.app_handle();
    let version = app
        .state::<Shared>()
        .lock()
        .pending_update
        .as_ref()
        .map(|update| update.version.clone());
    Ok(UpdateStatus {
        available: version.is_some(),
        version,
        current: app.package_info().version.to_string(),
    })
}

/// Same flow as the tray item "Install update", but the user must confirm it in a native
/// dialog first, since the page can ask. Resolves only on failure or cancel.
#[tauri::command]
pub async fn install_update(window: WebviewWindow) -> Result<(), String> {
    ensure_agent_page(&window)?;
    let app = window.app_handle().clone();
    let version = updates::pending_version(&app)?;
    if !updates::confirm_install(&app, &version).await {
        return Err("The update was not installed.".into());
    }
    updates::install(&app, Some(&version)).await
}

/// Native "Save as" dialog, then writes `content` to the chosen file. `Ok(None)` when
/// cancelled. Used for the encrypted backup-key file: the page sends the text, the
/// user picks where it goes, and nothing else on disk is touched.
///
/// The page's suggested name is reduced to a safe base name (`files::sanitize_save_name`),
/// and a chosen path with an executable or script extension is refused.
#[tauri::command]
pub async fn save_text_file(
    window: WebviewWindow,
    default_name: String,
    content: String,
) -> Result<Option<String>, String> {
    ensure_agent_page(&window)?;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(files::sanitize_save_name(&default_name))
        .add_filter("Age key file", &["age"])
        .add_filter("Text file", &["txt"])
        .save_file(move |picked| {
            let _ = sender.try_send(picked);
        });
    let Some(picked) = receiver.recv().await else {
        return Ok(None);
    };
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|error| error.to_string())?;
    if files::is_refused_target(&path) {
        return Err(
            "That name is not allowed: LazyBro will not save an executable or script. Choose a .age or .txt name."
                .into(),
        );
    }
    std::fs::write(&path, content.as_bytes())
        .map_err(|error| format!("The file couldn't be saved: {error}"))?;
    path.into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| "The selected file has a path that is not valid text.".to_string())
}

/// The largest file `open_text_file` reads. A LazyBro key file is a few hundred bytes.
const KEY_FILE_MAX_BYTES: u64 = 64 * 1024;

/// Native "Open" dialog filtered to key files, then the chosen file's text. `Ok(None)`
/// when cancelled. The page checks the file with its passphrase; nothing is written.
#[tauri::command]
pub async fn open_text_file(window: WebviewWindow) -> Result<Option<String>, String> {
    ensure_agent_page(&window)?;
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window
        .dialog()
        .file()
        .set_parent(&window)
        .add_filter("LazyBackup key file", &["age", "txt"])
        .pick_file(move |picked| {
            let _ = sender.try_send(picked);
        });
    let Some(picked) = receiver.recv().await else {
        return Ok(None);
    };
    let Some(file_path) = picked else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|error| error.to_string())?;
    let size = std::fs::metadata(&path)
        .map_err(|error| format!("The file couldn't be read: {error}"))?
        .len();
    if size > KEY_FILE_MAX_BYTES {
        return Err("That file is too large to be a LazyBackup key file.".to_string());
    }
    std::fs::read_to_string(&path)
        .map(Some)
        .map_err(|error| format!("The file couldn't be read: {error}"))
}

/// Native folder picker, parented to the calling window. `Ok(None)` when cancelled.
/// Errors if the chosen path is not valid UTF-8, since the page stores it as text.
#[tauri::command]
pub async fn pick_folder(
    window: WebviewWindow,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    ensure_agent_page(&window)?;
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
