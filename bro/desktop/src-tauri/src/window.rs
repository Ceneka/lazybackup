use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;

use crate::nav::{self, Navigation};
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
    let navigation_app = app.clone();
    let new_window_app = app.clone();
    let window = match WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::External(parsed))
        .title("LazyBro")
        .inner_size(1000.0, 760.0)
        .min_inner_size(420.0, 520.0)
        .on_navigation(move |target| guard_navigation(&navigation_app, target))
        .on_new_window(move |target, _features| {
            // A single-window app: links that would open a new window load here instead,
            // and anything else goes to the browser or is dropped.
            match nav::decide(&target, allowed_origin(&new_window_app).as_deref()) {
                Navigation::Allow => {
                    if let Some(main) = new_window_app.get_webview_window(MAIN_LABEL) {
                        let _ = main.navigate(target);
                    }
                }
                Navigation::OpenExternally => open_in_browser(&new_window_app, &target),
                Navigation::Block => {}
            }
            NewWindowResponse::Deny
        })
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

/// The origin the main window may show, if an agent has answered yet.
fn allowed_origin(app: &AppHandle) -> Option<String> {
    app.state::<Shared>().lock().allowed_origin.clone()
}

/// Allows the agent's own origin, sends other web links to the system browser and
/// blocks everything else. The window never leaves the agent's UI.
fn guard_navigation(app: &AppHandle, target: &Url) -> bool {
    match nav::decide(target, allowed_origin(app).as_deref()) {
        Navigation::Allow => true,
        Navigation::OpenExternally => {
            open_in_browser(app, target);
            false
        }
        Navigation::Block => {
            eprintln!("lazybro-desktop: blocked navigation to {target}");
            false
        }
    }
}

fn open_in_browser(app: &AppHandle, target: &Url) {
    if let Err(error) = app.opener().open_url(target.as_str(), None::<&str>) {
        eprintln!("lazybro-desktop: could not open {target} in the browser: {error}");
    }
}
