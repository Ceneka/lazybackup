use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::state::Shared;

pub const MAIN_LABEL: &str = "main";

/// Shows the LazyBro window, creating it on first use. Before the sidecar answers,
/// the request is remembered and honoured once it does.
pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    let url = {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        match inner.url.clone() {
            Some(url) => url,
            None => {
                inner.wants_window = true;
                return;
            }
        }
    };
    create(app, &url);
}

/// After a restart the agent may serve on the same URL with a new token, so an
/// open window is pointed at it again.
pub fn point_at(app: &AppHandle, url: &str) {
    let Some(window) = app.get_webview_window(MAIN_LABEL) else {
        return;
    };
    match url.parse::<tauri::Url>() {
        Ok(parsed) => {
            let _ = window.navigate(parsed);
        }
        Err(error) => eprintln!("lazybro-desktop: bad agent URL {url}: {error}"),
    }
}

fn create(app: &AppHandle, url: &str) {
    let parsed = match url.parse::<tauri::Url>() {
        Ok(parsed) => parsed,
        Err(error) => {
            eprintln!("lazybro-desktop: bad agent URL {url}: {error}");
            return;
        }
    };
    let window = match WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::External(parsed))
        .title("LazyBro")
        .inner_size(1000.0, 760.0)
        .min_inner_size(420.0, 520.0)
        .build()
    {
        Ok(window) => window,
        Err(error) => {
            eprintln!("lazybro-desktop: could not open the window: {error}");
            return;
        }
    };
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            // Closing hides the window. Only the tray's Quit ends LazyBro.
            api.prevent_close();
            let _ = handle.hide();
        }
    });
}
