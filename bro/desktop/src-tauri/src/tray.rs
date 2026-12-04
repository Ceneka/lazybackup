use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, Manager};

use crate::state::Shared;
use crate::{sidecar, updates, window};

pub fn install(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open LazyBro", true, None::<&str>)?;
    // Enabled once the sidecar answers (see sidecar::set_sync_enabled).
    let sync = MenuItem::with_id(app, "sync", "Sync now", false, None::<&str>)?;
    // Enabled by the update check once a newer release exists (see updates::check).
    let update = MenuItem::with_id(app, "update", "Install update", false, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit LazyBro", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &sync, &update, &separator, &quit])?;

    {
        let shared = app.state::<Shared>();
        let mut inner = shared.lock();
        inner.sync_item = Some(sync);
        inner.update_item = Some(update);
    }

    let mut tray = TrayIconBuilder::with_id("lazybro")
        .tooltip("LazyBro")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => window::show_main(app),
            "sync" => sidecar::sync_now(app),
            "update" => updates::install_from_tray(app),
            "quit" => sidecar::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                window::show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}
