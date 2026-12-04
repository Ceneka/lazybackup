fn main() {
    // Each command gets an `allow-<name>` permission, which the capabilities grant.
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "get_update",
            "install_update",
            "pick_folder",
            "save_text_file",
            "open_text_file",
        ]));
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
