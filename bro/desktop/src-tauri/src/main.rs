// Windowless in release builds: the tray icon and the LazyBro window are the UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod commands;
mod files;
mod nav;
mod paths;
mod protocol;
mod sidecar;
mod state;
mod tray;
mod updates;
mod window;

use tauri::RunEvent;

fn main() {
    let app = tauri::Builder::default()
        // Registered first so a second launch is handed to the running shell.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            window::show_main(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // The only IPC the remote LazyBro page can reach; see capabilities/agent-page.json.
        .invoke_handler(tauri::generate_handler![
            commands::get_update,
            commands::install_update,
            commands::pick_folder,
            commands::save_text_file,
            commands::open_text_file,
        ])
        .manage(state::Shared::default())
        .setup(|app| {
            tray::install(app)?;
            sidecar::start(app.handle());
            updates::start(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the LazyBro desktop shell");

    app.run(|app, event| match event {
        // Closing the window only hides it, so this fires only when the last window
        // is gone with no code (e.g. autostart, where no window was ever shown). The
        // tray keeps LazyBro alive; exits come from Quit (`app.exit`) or fatal errors.
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        RunEvent::Exit => sidecar::shutdown(app),
        _ => {}
    });
}
