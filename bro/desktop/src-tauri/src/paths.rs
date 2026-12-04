use std::env;
use std::path::PathBuf;

/// Mirrors `defaultDataDirFor` in bro/src/config.ts so the shell finds the same
/// `lazybro.log` the agent writes. `LAZYBRO_DATA_DIR` overrides it, as it does there.
pub fn data_dir() -> PathBuf {
    if let Some(dir) = env::var_os("LAZYBRO_DATA_DIR").filter(|dir| !dir.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = home_dir();
    if cfg!(windows) {
        let base = env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        return base.join("LazyBro");
    }
    if cfg!(target_os = "macos") {
        let next = home
            .join("Library")
            .join("Application Support")
            .join("LazyBro");
        let legacy = home.join(".local").join("share").join("lazybro");
        if !next.exists() && legacy.exists() {
            return legacy;
        }
        return next;
    }
    home.join(".local").join("share").join("lazybro")
}

pub fn log_file() -> PathBuf {
    data_dir().join("lazybro.log")
}

fn home_dir() -> PathBuf {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    env::var_os(var).map(PathBuf::from).unwrap_or_default()
}
